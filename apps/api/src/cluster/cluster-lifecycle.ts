import type { AgentHomeStore, JobPublisher, SandboxProvider } from "@rakazo/adapter-kit";
import { createAdapterContext } from "@rakazo/adapter-kit";
import {
  checkpointAndStopComputer,
  placedComputerOf,
  provisionComputer,
  recordClusterEvent,
  releaseComputerExecutionLease,
  toComputerRef,
} from "@rakazo/adapters";
import { ClientError, stoppedComputer } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { expireComputerExecutionLeases, runAsSystem } from "@rakazo/db";
import { acquireBootLease } from "../computers/computer-control.js";

/**
 * An operator's start, stop and delete for a placed bot's computer, the same steps the app takes
 * when its owner presses them. Placed computers are each one bot's, so no other bot is waiting.
 */

export interface ClusterLifecycleDeps {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  jobs: JobPublisher;
  events: ThreadEvents;
  dataDir: string;
}

function operatorContext(computer: { userId: string; spaceId: string }, botId: string, op: string) {
  return createAdapterContext({ userId: computer.userId, spaceId: computer.spaceId }, botId, op);
}

export async function startPlacedComputer(deps: ClusterLifecycleDeps, botId: string) {
  return runAsSystem("an operator starts a placed computer", async () => {
    const computer = await placedComputerOf(deps.prisma, botId);
    const runId = `operator:${crypto.randomUUID()}`;
    const { lease, owned } = await acquireBootLease(deps.prisma, {
      computerId: computer.id,
      runId,
      botId,
    });
    try {
      const ref = await provisionComputer(
        deps,
        computer.id,
        operatorContext(computer, botId, "cluster.start"),
      );
      return { computerId: computer.id, providerRef: ref.providerRef };
    } finally {
      if (owned) await releaseComputerExecutionLease(deps.prisma, lease);
    }
  });
}

export async function stopPlacedComputer(deps: ClusterLifecycleDeps, botId: string) {
  return runAsSystem("an operator stops a placed computer", async () => {
    const computer = await placedComputerOf(deps.prisma, botId);
    if (!computer.providerRef) return { computerId: computer.id, stopped: false };
    const claimed = await deps.prisma.computer.updateMany({
      where: {
        id: computer.id,
        state: { equals: computer.state, notIn: ["booting", "suspending", "quarantined"] },
        providerRef: computer.providerRef,
        maintenanceId: null,
      },
      data: { state: "suspending" },
    });
    if (claimed.count !== 1) throw new ClientError("CONFLICT", "The computer is busy.");
    await expireComputerExecutionLeases(deps.prisma, { computerId: computer.id, botId });
    const context = operatorContext(computer, botId, "cluster.stop");
    try {
      await checkpointAndStopComputer(deps, computer, toComputerRef(computer), context);
    } finally {
      await deps.prisma.computer.updateMany({
        where: { id: computer.id, state: "suspending" },
        data: stoppedComputer({ machine: "kept", control: "release" }),
      });
    }
    return { computerId: computer.id, stopped: true };
  });
}

/** Deletes the machine and its home on the host; the bot stays placed and starts afresh. */
export async function destroyPlacedComputer(deps: ClusterLifecycleDeps, botId: string) {
  return runAsSystem("an operator deletes a placed computer's machine", async () => {
    const computer = await placedComputerOf(deps.prisma, botId);
    if (computer.providerRef) {
      await deps.sandbox.destroy(
        toComputerRef(computer),
        operatorContext(computer, botId, "cluster.destroy"),
      );
    }
    await deps.prisma.computer.update({
      where: { id: computer.id },
      data: {
        ...stoppedComputer({ machine: "gone", control: "release" }),
        screenUrl: null,
        screenGeneration: { increment: 1 },
      },
    });
    if (!computer.providerRef) {
      const host = await deps.prisma.sandboxHost.findUnique({ where: { id: computer.hostId! } });
      await recordClusterEvent(deps.prisma, {
        action: "computer.destroyed",
        hostName: host?.name,
        botId,
        computerId: computer.id,
        actor: "operator",
      });
    }
    return { computerId: computer.id };
  });
}
