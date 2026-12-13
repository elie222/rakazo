import type { EgressDestination } from "@rakazo/contracts";
import type { SandboxHost } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { recordClusterEvent } from "./cluster-events.js";
import type { ComputerEgressDeps } from "./computer-egress.js";
import {
  allowComputerEgress,
  MAX_EGRESS_TTL_SECONDS,
  noteExpiredEgress,
  revokeComputerEgress,
  revokeEndedRunEgress,
  syncComputerEgress,
} from "./computer-egress.js";

/** Baseline grants are renewed this long before they run out. */
const BASELINE_RENEW_BEFORE_MS = 60 * 60 * 1000;

/**
 * Checks one host and records a change of state. A host that comes back gets its computers'
 * grants resent, since a restarted host starts from no egress at all.
 */
export async function checkSandboxHost(deps: ComputerEgressDeps, host: SandboxHost) {
  const { error, bootId } = await deps.hosts.check(host);
  const status = error ? "unavailable" : "healthy";
  // A supervisor that restarted while the host stayed up kept its rules but not their names.
  const restarted = Boolean(bootId && host.bootId && bootId !== host.bootId);
  if (bootId && bootId !== host.bootId) {
    await runAsSystem("record a supervisor start", () =>
      deps.prisma.sandboxHost.update({ where: { id: host.id }, data: { bootId } }),
    );
  }
  const changed = await runAsSystem("record a sandbox host's health", () =>
    deps.prisma.sandboxHost.updateMany({
      where: { id: host.id, status: { not: status } },
      data: { status, statusAt: new Date(), lastError: error ?? null },
    }),
  );
  if (changed.count === 0 && !restarted) return status;
  const computers = await runAsSystem("list a host's computers", () =>
    deps.prisma.computer.findMany({
      where: { hostId: host.id },
      select: { id: true, providerRef: true, egressIp: true, bots: { select: { id: true } } },
    }),
  );
  if (changed.count > 0) {
    await recordClusterEvent(deps.prisma, {
      action: status === "healthy" ? "host.healthy" : "host.unavailable",
      hostName: host.name,
      actor: "system:health",
      detail: { error, previous: host.status, computers: computers.length, bootId },
    });
  }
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
    return status;
  }
  for (const computer of computers.filter((entry) => entry.providerRef)) {
    await syncComputerEgress(deps, computer.id).catch((syncError) =>
      // A computer whose machine went with the host is started afresh, with its grants, on use.
      getLogger().warn("cluster.egress_resync_failed", { "computer.id": computer.id, syncError }),
    );
  }
  return status;
}

/** Replaces baseline grants close to their end with fresh ones for the same destinations. */
export async function renewBaselineEgress(deps: ComputerEgressDeps) {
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
    await allowComputerEgress(deps, {
      computerId: grant.computerId,
      destinations: grant.destinations as EgressDestination[],
      ttlSeconds: MAX_EGRESS_TTL_SECONDS,
      source: "baseline",
      dns: grant.dns,
      actor: "system:baseline",
      reason: "baseline renewed",
    });
    await revokeComputerEgress(deps, {
      computerId: grant.computerId,
      grantId: grant.id,
      actor: "system:baseline",
      reason: "replaced by a renewed baseline",
    });
  }
}

/**
 * The cluster's safety net: host health, expired grants, baseline renewal. Hosts are checked
 * together so one slow host does not hold up the others.
 */
export function startClusterSweeper(deps: ComputerEgressDeps, intervalMs = 15_000) {
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      const hosts = await runAsSystem("list sandbox hosts", () =>
        deps.prisma.sandboxHost.findMany(),
      );
      await Promise.all(hosts.map((host) => checkSandboxHost(deps, host)));
      await noteExpiredEgress(deps);
      await revokeEndedRunEgress(deps);
      await renewBaselineEgress(deps);
    } catch (error) {
      getLogger().error("cluster.sweep_failed", { error });
    } finally {
      running = false;
    }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
