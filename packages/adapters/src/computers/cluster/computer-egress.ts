import type { ComputerRef } from "@rakazo/adapter-kit";
import type { EgressDestination } from "@rakazo/contracts";
import { EgressDestinationSchema, isEgressIpv4, MAX_EGRESS_GRANTS } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, ClientError } from "@rakazo/core";
import type { Computer, ComputerEgressGrant, PrismaClient, SandboxHost } from "@rakazo/db";
import { readJsonColumn, runAsSystem } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import { toComputerRef } from "../screens/computer-support.js";
import { clusterContext, recordClusterEvent, servedBot } from "./cluster-events.js";
import { CLUSTER_KIND } from "./cluster-sandbox.js";
import type { SandboxHostClients } from "./sandbox-hosts.js";

// Grants are rows here; the host enforces the live ones until their expiry. Every change resends
// the computer's whole set, so a host that restarted or missed a change converges on the next.

const MIN_EGRESS_TTL_SECONDS = 10;
export const MAX_EGRESS_TTL_SECONDS = 24 * 60 * 60;

type EgressGrantSource = "operator" | "baseline" | "approval";

export interface ComputerEgressDeps {
  prisma: PrismaClient;
  hosts: SandboxHostClients;
}

type PlacedComputer = Computer & { host: SandboxHost | null };

const destinationsSchema = z.array(EgressDestinationSchema).min(1).max(64);

const StoredDestinations = z.array(EgressDestinationSchema);

/** A grant's destinations as stored; a row in another shape opens nothing. */
export function grantDestinations(grant: {
  id: string;
  destinations: unknown;
}): EgressDestination[] {
  return readJsonColumn(
    StoredDestinations,
    grant.destinations,
    { table: "computer_egress_grants", column: "destinations", id: grant.id },
    { fallback: [] },
  );
}

function parseEgressDestinations(value: unknown): EgressDestination[] {
  const parsed = destinationsSchema.safeParse(value);
  if (!parsed.success)
    throw new ClientError(
      "BAD_REQUEST",
      "Destinations are IPv4 addresses, IPv4 CIDRs or DNS names, with optional ports.",
    );
  return parsed.data;
}

/** "host", "host:443", "host:80,443" or "10.0.0.0/8:22" → a destination. */
export function parseEgressDestination(value: string): EgressDestination {
  const match = /^(.+?)(?::(\d+(?:,\d+)*))?$/.exec(value.trim());
  const host = match?.[1] ?? value;
  const ports = match?.[2]?.split(",").map(Number);
  return parseEgressDestinations([{ host, ...(ports ? { ports } : {}) }])[0]!;
}

function clampTtl(ttlSeconds: number) {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < MIN_EGRESS_TTL_SECONDS)
    throw new ClientError("BAD_REQUEST", `A grant lasts at least ${MIN_EGRESS_TTL_SECONDS}s.`);
  return Math.min(Math.floor(ttlSeconds), MAX_EGRESS_TTL_SECONDS);
}

async function loadPlaced(prisma: PrismaClient, computerId: string): Promise<PlacedComputer> {
  const computer = await runAsSystem("load a governed computer", () =>
    prisma.computer.findUnique({ where: { id: computerId }, include: { host: true } }),
  );
  if (!computer) throw new ClientError("NOT_FOUND", "No such computer.");
  if (computer.kind !== CLUSTER_KIND || !computer.host)
    throw new ClientError("CONFLICT", "Egress is governed only on computers placed on a host.");
  return computer;
}

function liveGrantsWhere(computerId: string, now = new Date()) {
  return { computerId, revokedAt: null, expiresAt: { gt: now } };
}

/**
 * Sends the computer's live grants to its host. A computer that has never started has nothing to
 * send them to yet: its host's default is no egress, and the start sends them.
 */
export async function syncComputerEgress(
  deps: ComputerEgressDeps,
  computerId: string,
  /** The machine just started, before its row records it. */
  started?: ComputerRef,
) {
  const computer = await loadPlaced(deps.prisma, computerId);
  const ref = started ?? (computer.providerRef ? toComputerRef(computer) : undefined);
  if (!ref) return undefined;
  const { revision, grants } = await runAsSystem("read live egress grants", async () => {
    // Taken before the read, from the one clock every process shares: a policy read after a
    // revoke always carries a later revision than one read before it.
    const [clock] = await deps.prisma.$queryRaw<{ micros: bigint }[]>`
      SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint AS micros`;
    const live = await deps.prisma.computerEgressGrant.findMany({
      where: liveGrantsWhere(computer.id),
      orderBy: { createdAt: "asc" },
    });
    // A run's grant goes only while the run does: its cleanup may not have run yet.
    const ended = await endedRuns(deps.prisma, live);
    const grants = live.filter((grant) => !grant.runId || !ended.has(grant.runId));
    return { revision: Number(clock!.micros), grants };
  });
  const provider = await deps.hosts.forHost(computer.host!);
  return provider.setEgress(
    ref,
    {
      revision,
      grants: grants.map((grant) => ({
        id: grant.id,
        destinations: grantDestinations(grant),
        expiresAt: grant.expiresAt.toISOString(),
        ...(grant.dns ? { dns: true } : {}),
      })),
    },
    clusterContext(computer, "computer.egress.sync"),
  );
}

interface AllowEgressInput {
  computerId: string;
  destinations: EgressDestination[];
  ttlSeconds: number;
  source: EgressGrantSource;
  actor: string;
  reason?: string;
  dns?: boolean;
  runId?: string;
  /** The approved action this opening carries out; at most one grant per approval. */
  effectId?: string;
  /** A grant this one replaces, so it does not count against the limit. */
  replaces?: string;
}

/**
 * Opens destinations for a computer until the TTL runs out. With an effect id, a second call for
 * the same approval returns the first grant while it is open, and opens nothing new.
 */
export async function allowComputerEgress(
  deps: ComputerEgressDeps,
  input: AllowEgressInput,
): Promise<{ grant: ComputerEgressGrant; created: boolean }> {
  const destinations = parseEgressDestinations(input.destinations);
  const ttl = clampTtl(input.ttlSeconds);
  const computer = await loadPlaced(deps.prisma, input.computerId);
  const botId = await servedBot(deps.prisma, computer);
  const { grant, created } = await runAsSystem("open computer egress", () =>
    deps.prisma.$transaction(async (tx) => {
      // One opening at a time per computer, so the limit holds and an approval opens one grant.
      await tx.$queryRaw`SELECT id FROM computers WHERE id = ${computer.id} FOR UPDATE`;
      // Read again under the lock: a move that committed meanwhile revoked this computer's
      // grants, and one opened now would follow the bot to its new host.
      const locked = await tx.computer.findUnique({
        where: { id: computer.id },
        select: { hostId: true },
      });
      if (locked?.hostId !== computer.hostId)
        throw new ClientError("CONFLICT", "The bot was just moved; try again.");
      if (input.effectId) {
        const existing = await tx.computerEgressGrant.findUnique({
          where: { effectId: input.effectId },
        });
        if (existing) {
          if (existing.revokedAt || existing.expiresAt <= new Date())
            throw new ClientError(
              "CONFLICT",
              "The egress this approval opened has already closed.",
            );
          return { grant: existing, created: false };
        }
      }
      if (input.runId) {
        const run = await tx.run.findUnique({
          where: { id: input.runId },
          select: { status: true },
        });
        if (!run || !(ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status))
          throw new ClientError("CONFLICT", "The run that asked for this has ended.");
      }
      // A host applies at most this many at once; queuing more would refuse them all.
      const live = await tx.computerEgressGrant.count({
        where: {
          ...liveGrantsWhere(computer.id),
          ...(input.replaces ? { id: { not: input.replaces } } : {}),
        },
      });
      if (live >= MAX_EGRESS_GRANTS)
        throw new ClientError(
          "CONFLICT",
          `A computer holds at most ${MAX_EGRESS_GRANTS} grants; revoke one first.`,
        );
      const grant = await tx.computerEgressGrant.create({
        data: {
          computerId: computer.id,
          destinations,
          dns: input.dns ?? false,
          expiresAt: new Date(Date.now() + ttl * 1000),
          source: input.source,
          effectId: input.effectId ?? null,
          runId: input.runId ?? null,
          actor: input.actor,
          reason: input.reason ?? null,
        },
      });
      if (input.replaces) {
        // Swapped in one step, so an interrupted swap never leaves both grants live.
        const replaced = await tx.computerEgressGrant.updateManyAndReturn({
          where: { id: input.replaces, computerId: computer.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        if (replaced.length !== 1)
          throw new ClientError("CONFLICT", "The grant this replaces was closed meanwhile.");
        await recordClusterEvent(tx, {
          action: "egress.revoked",
          hostName: computer.host!.name,
          botId,
          computerId: computer.id,
          egressIp: computer.egressIp,
          destinations: replaced.flatMap(grantDestinations),
          actor: input.actor,
          facts: { grantIds: [input.replaces], reason: "replaced", by: grant.id },
        });
      }
      return { grant, created: true };
    }),
  );
  if (!created) return { grant, created };
  try {
    const applied = await syncComputerEgress(deps, computer.id);
    await recordClusterEvent(deps.prisma, {
      action: "egress.allowed",
      hostName: computer.host!.name,
      botId,
      computerId: computer.id,
      egressIp: computer.egressIp,
      destinations,
      actor: input.actor,
      runId: input.runId,
      facts: {
        grantId: grant.id,
        source: input.source,
        expiresAt: grant.expiresAt.toISOString(),
        reason: input.reason,
        applied: applied ? applied.grants.find((entry) => entry.id === grant.id) : "on next start",
      },
    });
  } catch (error) {
    // A baseline is the operator's standing policy: it stays, and reaches the host on the next
    // resync once the host answers again.
    if (input.source === "baseline") {
      getLogger().warn("cluster.egress_baseline_pending", {
        "computer.id": computer.id,
        error: error instanceof Error ? error.message : String(error),
      });
      // Recorded now, so the grant upkeep later delivers has its who and what on record.
      await recordClusterEvent(deps.prisma, {
        action: "egress.allowed",
        hostName: computer.host!.name,
        botId,
        computerId: computer.id,
        egressIp: computer.egressIp,
        destinations,
        actor: input.actor,
        facts: {
          grantId: grant.id,
          source: input.source,
          expiresAt: grant.expiresAt.toISOString(),
          reason: input.reason,
          applied: "when the host answers",
        },
      });
      return { grant, created };
    }
    // Never enforced, so never open: remove the row, so a retry of the same approval can open it.
    await runAsSystem("withdraw an egress grant the host refused", () =>
      deps.prisma.computerEgressGrant.delete({ where: { id: grant.id } }),
    );
    await recordClusterEvent(deps.prisma, {
      action: "egress.refused",
      hostName: computer.host!.name,
      botId,
      computerId: computer.id,
      destinations,
      actor: input.actor,
      runId: input.runId,
      facts: { grantId: grant.id, error: error instanceof Error ? error.message : String(error) },
    });
    throw error;
  }
  return { grant, created };
}

/**
 * Closes grants now: one by id, every grant a run opened, or all of the computer's. The host
 * stops forwarding at once, including connections already open.
 */
export async function revokeComputerEgress(
  deps: ComputerEgressDeps,
  input: { computerId: string; grantId?: string; runId?: string; actor: string; reason?: string },
) {
  const computer = await loadPlaced(deps.prisma, input.computerId);
  const botId = await servedBot(deps.prisma, computer);
  const now = new Date();
  // Closed and recorded together, before the host is told: closed on record even if it is down.
  const closing = await runAsSystem("close computer egress", () =>
    deps.prisma.$transaction(async (tx) => {
      const grants = await tx.computerEgressGrant.findMany({
        where: {
          ...liveGrantsWhere(computer.id, now),
          ...(input.grantId !== undefined ? { id: input.grantId } : {}),
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
        },
      });
      const closed = grants.length
        ? await tx.computerEgressGrant.updateManyAndReturn({
            where: { id: { in: grants.map((grant) => grant.id) }, revokedAt: null },
            data: { revokedAt: now },
          })
        : [];
      if (closed.length)
        await recordClusterEvent(tx, {
          action: "egress.revoked",
          hostName: computer.host!.name,
          botId,
          computerId: computer.id,
          egressIp: computer.egressIp,
          destinations: closed.flatMap(grantDestinations),
          actor: input.actor,
          runId: input.runId,
          facts: { grantIds: closed.map((grant) => grant.id), reason: input.reason },
        });
      return closed;
    }),
  );
  // Sent even when nothing was live here, so a host holding stale rules is brought back.
  await syncComputerEgress(deps, computer.id);
  return closing.length;
}

/**
 * Closes the live grants of runs that have ended: one run's when it finishes, or, from the
 * sweeper, any whose run ended without closing them. A run still going keeps its grants.
 */
async function endedRuns(prisma: PrismaClient, grants: ReadonlyArray<{ runId: string | null }>) {
  const runIds = [...new Set(grants.flatMap((grant) => (grant.runId ? [grant.runId] : [])))];
  if (!runIds.length) return new Set<string>();
  const active = await prisma.run.findMany({
    where: { id: { in: runIds }, status: { in: [...ACTIVE_RUN_STATUSES] } },
    select: { id: true },
  });
  const going = new Set(active.map((run) => run.id));
  return new Set(runIds.filter((id) => !going.has(id)));
}

export async function revokeEndedRunEgress(deps: ComputerEgressDeps, runId?: string) {
  const open = await runAsSystem("find egress ended runs opened", () =>
    deps.prisma.computerEgressGrant.findMany({
      where: {
        ...(runId ? { runId } : { runId: { not: null } }),
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      // Live grants are few (at most 32 a computer), so every pair is read and none is skipped.
      distinct: ["computerId", "runId"],
      select: { computerId: true, runId: true },
    }),
  );
  const ended = await runAsSystem("check which runs have ended", () =>
    endedRuns(deps.prisma, open),
  );
  for (const { computerId, runId } of open.filter((grant) => ended.has(grant.runId!))) {
    // Closed in the database before the host is told; a host that is down catches up on return.
    await bestEffort(
      "close an ended run's egress",
      revokeComputerEgress(deps, {
        computerId,
        runId: runId ?? undefined,
        actor: "system:run-ended",
        reason: "the run that opened it ended",
      }),
    );
  }
}

/**
 * Records grants whose time ran out. The host's kernel already stopped them at that instant;
 * this only notes it and clears the host's dead rules.
 */
export async function noteExpiredEgress(deps: ComputerEgressDeps) {
  const now = new Date();
  const expired = await runAsSystem("find expired egress grants", () =>
    deps.prisma.computerEgressGrant.findMany({
      where: { revokedAt: null, expiresAt: { lte: now } },
      include: { computer: { include: { host: true } } },
      take: 500,
    }),
  );
  for (const grant of expired) {
    const botId = await servedBot(deps.prisma, grant.computer);
    // Marked and recorded together, so an expiry is never closed without its record.
    await runAsSystem("note an expired egress grant", () =>
      deps.prisma.$transaction(async (tx) => {
        const marked = await tx.computerEgressGrant.updateMany({
          where: { id: grant.id, revokedAt: null },
          data: { revokedAt: grant.expiresAt },
        });
        if (marked.count !== 1) return;
        await recordClusterEvent(tx, {
          action: "egress.expired",
          hostName: grant.computer.host?.name,
          botId,
          computerId: grant.computerId,
          egressIp: grant.computer.egressIp,
          destinations: grant.destinations,
          runId: grant.runId,
          actor: "system:expiry",
          facts: { grantId: grant.id, expiresAt: grant.expiresAt.toISOString() },
        });
      }),
    );
  }
  const computers = [...new Set(expired.map((grant) => grant.computerId))];
  for (const computerId of computers) {
    await bestEffort("clear expired egress on a host", syncComputerEgress(deps, computerId));
  }
  return expired.length;
}

/**
 * Has the computer fetch an IP-echo service and records the address it was seen from. The echo
 * service must already be reachable: a computer with no egress has no way to ask.
 */
export async function observeComputerEgressIp(
  deps: ComputerEgressDeps,
  input: { computerId: string; echoUrl: string; actor: string },
) {
  const url = URL.canParse(input.echoUrl) ? new URL(input.echoUrl) : undefined;
  if (!url) throw new ClientError("BAD_REQUEST", "The echo URL is not a URL.");
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new ClientError("BAD_REQUEST", "The echo URL must use http or https.");
  if (url.username || url.password || url.search)
    throw new ClientError("BAD_REQUEST", "The echo URL takes no credentials or query.");
  const computer = await loadPlaced(deps.prisma, input.computerId);
  if (!computer.providerRef) throw new ClientError("CONFLICT", "The computer has not started.");
  const provider = await deps.hosts.forHost(computer.host!);
  let stdout = "";
  let exit = -1;
  for await (const event of provider.execute(
    toComputerRef(computer),
    { argv: ["curl", "-fsS", "-m", "10", url.toString()], timeoutMs: 20_000 },
    clusterContext(computer, "computer.egress.observe"),
  )) {
    if (event.type === "stdout") stdout += event.data;
    if (event.type === "exit") exit = event.code;
  }
  const address = stdout.trim().split(/\s+/)[0] ?? "";
  if (exit !== 0 || !isEgressIpv4(address))
    throw new ClientError("SERVICE_UNAVAILABLE", "The computer could not reach the echo service.");
  const at = new Date();
  // Only while the computer is still the machine probed: a move meanwhile reset the address.
  const recorded = await runAsSystem("record a computer's egress address", () =>
    deps.prisma.computer.updateMany({
      where: { id: computer.id, hostId: computer.hostId, providerRef: computer.providerRef },
      data: { egressIp: address, egressIpAt: at },
    }),
  );
  if (recorded.count !== 1)
    throw new ClientError("CONFLICT", "The bot was moved while its address was observed.");
  await recordClusterEvent(deps.prisma, {
    action: "egress.observed",
    hostName: computer.host!.name,
    botId: await servedBot(deps.prisma, computer),
    computerId: computer.id,
    egressIp: address,
    actor: input.actor,
    facts: { echo: url.origin, previous: computer.egressIp },
  });
  return address;
}

/**
 * Whether the computer can open a TCP connection to a destination now: an operator's check that
 * the host enforces what the control plane granted. Records nothing; it changes nothing.
 */
export async function probeComputerEgress(
  deps: ComputerEgressDeps,
  input: { computerId: string; destination: string },
) {
  const destination = parseEgressDestination(input.destination);
  const port = destination?.ports?.[0];
  if (destination.ports?.length !== 1 || !port)
    throw new ClientError("BAD_REQUEST", "Probe one destination as host:port.");
  const computer = await loadPlaced(deps.prisma, input.computerId);
  if (!computer.providerRef) throw new ClientError("CONFLICT", "The computer has not started.");
  const provider = await deps.hosts.forHost(computer.host!);
  let exit = -1;
  for await (const event of provider.execute(
    toComputerRef(computer),
    {
      // bash opens the socket itself, so the probe needs no tool the image might lack.
      argv: [
        "timeout",
        "6",
        "bash",
        "-c",
        'exec 3<>"/dev/tcp/$0/$1"',
        destination.host,
        String(port),
      ],
      timeoutMs: 15_000,
    },
    clusterContext(computer, "computer.egress.probe"),
  )) {
    if (event.type === "exit") exit = event.code;
  }
  return { reachable: exit === 0, host: computer.host!.name };
}

/** The computer's grants as recorded, and the rules its host enforces now. */
export async function readComputerEgress(deps: ComputerEgressDeps, computerId: string) {
  const computer = await loadPlaced(deps.prisma, computerId);
  const grants = await runAsSystem("read egress grants", () =>
    deps.prisma.computerEgressGrant.findMany({
      where: liveGrantsWhere(computer.id),
      orderBy: { createdAt: "asc" },
    }),
  );
  const enforced = computer.providerRef
    ? await (await deps.hosts.forHost(computer.host!))
        .readEgress(toComputerRef(computer), clusterContext(computer, "computer.egress.read"))
        .catch((error) => ({ error: error instanceof Error ? error.message : String(error) }))
    : undefined;
  return { computer, grants, enforced };
}
