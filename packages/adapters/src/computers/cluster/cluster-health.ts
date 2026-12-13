import type { SandboxHost } from "@rakazo/db";
import { readJsonColumn, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { clusterContext, recordClusterEvent } from "./cluster-events.js";
import { CLUSTER_KIND } from "./cluster-sandbox.js";
import type { ComputerEgressDeps } from "./computer-egress.js";
import {
  allowComputerEgress,
  grantDestinations,
  MAX_EGRESS_TTL_SECONDS,
  noteExpiredEgress,
  revokeComputerEgress,
  revokeEndedRunEgress,
  syncComputerEgress,
} from "./computer-egress.js";

/** Baseline grants are renewed this long before they run out. */
const BASELINE_RENEW_BEFORE_MS = 60 * 60 * 1000;

/** Checks one host and records a change of state. */
export async function checkSandboxHost(deps: ComputerEgressDeps, host: SandboxHost) {
  const { error } = await deps.hosts.check(host);
  const status = error ? "unavailable" : "healthy";
  const changed = await runAsSystem("record a sandbox host's health", () =>
    deps.prisma.sandboxHost.updateMany({
      // Only if the host is still the one probed: a check that finishes after the operator
      // re-registered it must not overwrite what the new address or token gives.
      where: {
        id: host.id,
        status: { not: status },
        supervisorUrl: host.supervisorUrl,
        tokenCipher: host.tokenCipher,
      },
      data: { status, statusAt: new Date(), lastError: error ?? null },
    }),
  );
  if (changed.count === 0) return status;
  const computers = await runAsSystem("list a host's computers", () =>
    deps.prisma.computer.findMany({
      where: { hostId: host.id },
      select: { id: true, egressIp: true, bots: { select: { id: true } } },
    }),
  );
  await recordClusterEvent(deps.prisma, {
    action: status === "healthy" ? "host.healthy" : "host.unavailable",
    hostName: host.name,
    actor: "system:health",
    facts: { error, previous: host.status, computers: computers.length },
  });
  if (status === "unavailable") {
    for (const computer of computers) {
      await recordClusterEvent(deps.prisma, {
        action: "computer.unavailable",
        hostName: host.name,
        botId: computer.bots[0]?.id,
        computerId: computer.id,
        egressIp: computer.egressIp,
        actor: "system:health",
      });
    }
  }
  return status;
}

/**
 * Resends every started computer's grants to a healthy host. Each send carries the whole set,
 * so a host that restarted, or missed a change while unreachable, converges within a pass.
 */
async function resyncHostEgress(deps: ComputerEgressDeps, host: SandboxHost) {
  const computers = await runAsSystem("list a host's started computers", () =>
    deps.prisma.computer.findMany({
      where: { hostId: host.id, providerRef: { not: null } },
      select: { id: true },
    }),
  );
  for (const computer of computers) {
    await bestEffort(
      "resend a computer's egress to its host",
      syncComputerEgress(deps, computer.id),
    );
  }
}

const LeftBehindFacts = z.object({
  leftOnHost: z.string().optional(),
  // Who the machine belonged to, so it can be deleted even once its computer record is gone.
  leftFor: z.object({ homeKey: z.string(), userId: z.string(), spaceId: z.string() }).optional(),
});

function leftBehind(event: { seq: bigint; facts: unknown }) {
  return readJsonColumn(
    LeftBehindFacts,
    event.facts,
    { table: "cluster_events", column: "facts", id: event.seq.toString() },
    { fallback: {} },
  );
}

function leftOnHost(event: { seq: bigint; facts: unknown }) {
  return leftBehind(event).leftOnHost;
}

/**
 * Deletes machines left on a host when their bots moved off it while it was down. They hold
 * whatever grants their host last had until those expire, so they go as soon as it answers.
 */
/** Machines a move left on a host that are not deleted yet, oldest first. */
export async function machinesLeftOn(
  prisma: ComputerEgressDeps["prisma"],
  host: Pick<SandboxHost, "name">,
) {
  const events = await runAsSystem("find machines left on a host", () =>
    prisma.clusterEvent.findMany({
      where: {
        OR: [
          { action: "placement.moved", facts: { path: ["from"], equals: host.name } },
          { action: { in: ["placement.set", "placement.moved"] }, hostName: host.name },
          { action: "computer.destroyed", hostName: host.name },
        ],
      },
      select: { seq: true, action: true, hostName: true, computerId: true, facts: true },
      orderBy: { seq: "asc" },
    }),
  );
  // Placed back on this host since: the machine there is the computer's own again.
  const returned = (computerId: string, after: bigint) =>
    events.some(
      (later) =>
        later.seq > after &&
        later.computerId === computerId &&
        later.hostName === host.name &&
        later.action.startsWith("placement."),
    );
  const deleted = new Set(
    events.filter((event) => event.action === "computer.destroyed").map(leftOnHost),
  );
  return events.flatMap((event) => {
    if (event.action !== "placement.moved" || event.hostName === host.name) return [];
    const { leftOnHost: providerRef, leftFor } = leftBehind(event);
    if (!providerRef || !event.computerId || deleted.has(providerRef)) return [];
    if (returned(event.computerId, event.seq)) return [];
    return [{ computerId: event.computerId, providerRef, leftFor }];
  });
}

async function deleteLeftBehind(deps: ComputerEgressDeps, host: SandboxHost) {
  for (const { computerId, providerRef, leftFor } of await machinesLeftOn(deps.prisma, host)) {
    await bestEffort(
      "delete a machine left on a host",
      (async () => {
        const computer = await runAsSystem("load a moved computer", () =>
          deps.prisma.computer.findUnique({ where: { id: computerId } }),
        );
        const owner = computer ?? leftFor;
        // No one to name it by: leave it rather than record a delete that did not happen.
        if (!owner) return;
        const provider = await deps.hosts.forHost(host);
        await provider.destroy(
          { id: providerRef, botId: owner.homeKey, kind: CLUSTER_KIND, providerRef },
          clusterContext(owner, "computer.left_behind.delete"),
        );
        await recordClusterEvent(deps.prisma, {
          action: "computer.destroyed",
          hostName: host.name,
          computerId,
          actor: "system:health",
          facts: { leftOnHost: providerRef },
        });
      })(),
    );
  }
}

/** Replaces baseline grants close to their end with fresh ones for the same destinations. */
async function renewBaselineEgress(deps: ComputerEgressDeps) {
  const ending = await runAsSystem("find baseline grants to renew", () =>
    deps.prisma.computerEgressGrant.findMany({
      where: {
        source: "baseline",
        revokedAt: null,
        expiresAt: { gt: new Date(), lte: new Date(Date.now() + BASELINE_RENEW_BEFORE_MS) },
      },
    }),
  );
  for (const grant of ending) {
    // One computer whose host is down must not hold up the others' renewals.
    await bestEffort(
      "renew a baseline egress grant",
      (async () => {
        const renewed = await allowComputerEgress(deps, {
          computerId: grant.computerId,
          destinations: grantDestinations(grant),
          ttlSeconds: MAX_EGRESS_TTL_SECONDS,
          source: "baseline",
          dns: grant.dns,
          actor: "system:baseline",
          reason: "baseline renewed",
          // Renewal swaps one grant for another, so a computer at its limit can still renew.
          replaces: grant.id,
        });
        const replaced = await revokeComputerEgress(deps, {
          computerId: grant.computerId,
          grantId: grant.id,
          actor: "system:baseline",
          reason: "replaced by a renewed baseline",
        });
        // Revoked or replaced since it was read: the renewal must not bring it back.
        if (replaced === 0)
          await revokeComputerEgress(deps, {
            computerId: grant.computerId,
            grantId: renewed.grant.id,
            actor: "system:baseline",
            reason: "the baseline it renewed was closed meanwhile",
          });
      })(),
    );
  }
}

/**
 * One pass of the cluster's safety net: host health, each healthy host's grants resent, machines
 * left behind deleted, expired grants, grants of ended runs and baseline renewal. Hosts are
 * checked together so one slow host does not hold up the others.
 */
export async function reconcileSandboxHosts(deps: ComputerEgressDeps) {
  const hosts = await runAsSystem("list sandbox hosts", () => deps.prisma.sandboxHost.findMany());
  if (hosts.length === 0) return;
  // Ended runs first, so no resync below carries their grants.
  await revokeEndedRunEgress(deps);
  await Promise.all(
    hosts.map(async (host) => {
      if ((await checkSandboxHost(deps, host)) !== "healthy") return;
      await resyncHostEgress(deps, host);
      await deleteLeftBehind(deps, host);
    }),
  );
  await noteExpiredEgress(deps);
  await renewBaselineEgress(deps);
}
