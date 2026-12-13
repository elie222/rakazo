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
      where: { id: host.id, status: { not: status } },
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

const LeftBehindFacts = z.object({ leftOnHost: z.string().optional() });

function leftOnHost(event: { seq: bigint; facts: unknown }) {
  return readJsonColumn(
    LeftBehindFacts,
    event.facts,
    { table: "cluster_events", column: "facts", id: event.seq.toString() },
    { fallback: {} },
  ).leftOnHost;
}

/**
 * Deletes machines left on a host when their bots moved off it while it was down. They hold
 * whatever grants their host last had until those expire, so they go as soon as it answers.
 */
async function deleteLeftBehind(deps: ComputerEgressDeps, host: SandboxHost) {
  const events = await runAsSystem("find machines left on a host", () =>
    deps.prisma.clusterEvent.findMany({
      where: {
        OR: [
          { action: "placement.moved", facts: { path: ["from"], equals: host.name } },
          { action: "computer.destroyed", hostName: host.name },
        ],
      },
      select: { seq: true, action: true, computerId: true, facts: true },
    }),
  );
  const deleted = new Set(
    events.filter((event) => event.action === "computer.destroyed").map(leftOnHost),
  );
  for (const event of events) {
    const providerRef = event.action === "placement.moved" ? leftOnHost(event) : undefined;
    if (!providerRef || !event.computerId || deleted.has(providerRef)) continue;
    const computerId = event.computerId;
    await bestEffort(
      "delete a machine left on a host",
      (async () => {
        const computer = await runAsSystem("load a moved computer", () =>
          deps.prisma.computer.findUnique({ where: { id: computerId } }),
        );
        if (computer) {
          const provider = await deps.hosts.forHost(host);
          await provider.destroy(
            { id: providerRef, botId: computer.homeKey, kind: CLUSTER_KIND, providerRef },
            clusterContext(computer, "computer.left_behind.delete"),
          );
        }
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
  await Promise.all(
    hosts.map(async (host) => {
      if ((await checkSandboxHost(deps, host)) !== "healthy") return;
      await resyncHostEgress(deps, host);
      await deleteLeftBehind(deps, host);
    }),
  );
  await noteExpiredEgress(deps);
  await revokeEndedRunEgress(deps);
  await renewBaselineEgress(deps);
}
