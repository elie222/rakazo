import type { SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { recordClusterEvent } from "./cluster-events.js";
import { ClusterSandbox } from "./cluster-sandbox.js";
import { revokeEndedRunEgress, syncComputerEgress } from "./computer-egress.js";
import type { HostSecrets } from "./sandbox-hosts.js";
import { SandboxHostClients } from "./sandbox-hosts.js";

/**
 * Puts the cluster router in front of a deployment's sandbox. Computers that are not placed on a
 * sandbox host never reach it, so a deployment with no hosts runs as it did.
 */
export function withSandboxHosts(
  inner: SandboxProvider,
  deps: { prisma: PrismaClient; secrets: HostSecrets },
) {
  const hosts = new SandboxHostClients(deps.prisma, deps.secrets);
  const egressDeps = { prisma: deps.prisma, hosts };
  const computerOf = (homeKey: string) =>
    runAsSystem("find a placed computer", () =>
      deps.prisma.computer.findUnique({
        where: { homeKey },
        include: { host: true, bots: { select: { id: true } } },
      }),
    );
  return new ClusterSandbox(inner, deps.prisma, hosts, {
    async started(homeKey, ref) {
      const computer = await computerOf(homeKey);
      if (!computer?.host) return;
      try {
        await syncComputerEgress(egressDeps, computer.id, ref);
      } catch (error) {
        // The computer is up with no egress: what its host starts every computer with.
        getLogger().error("cluster.egress_sync_failed", { "computer.id": computer.id, error });
      }
      await recordClusterEvent(deps.prisma, {
        action: "computer.provisioned",
        hostName: computer.host.name,
        botId: computer.bots[0]?.id,
        computerId: computer.id,
        egressIp: computer.egressIp,
        actor: "system:lifecycle",
        detail: { providerRef: ref.providerRef, fresh: ref.fresh ?? false },
      });
    },
    async stopped(homeKey, action) {
      const computer = await computerOf(homeKey);
      if (!computer?.host) return;
      await recordClusterEvent(deps.prisma, {
        action: action === "stopped" ? "computer.stopped" : "computer.destroyed",
        hostName: computer.host.name,
        botId: computer.bots[0]?.id,
        computerId: computer.id,
        egressIp: computer.egressIp,
        actor: "system:lifecycle",
      });
    },
  });
}

/** The sandbox-host clients behind a run sandbox, when it routes to hosts. */
export function sandboxHostsOf(sandbox: SandboxProvider) {
  return sandbox instanceof ClusterSandbox ? sandbox.hosts : undefined;
}

/** Closes what a finished run opened. Its grants would expire anyway; this closes them now. */
export async function closeRunEgress(
  deps: { prisma: PrismaClient; sandbox: SandboxProvider },
  runId: string,
) {
  const hosts = sandboxHostsOf(deps.sandbox);
  if (!hosts) return;
  await revokeEndedRunEgress({ prisma: deps.prisma, hosts }, runId);
}
