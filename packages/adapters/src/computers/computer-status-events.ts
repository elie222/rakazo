import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { deploymentModelChangesScope } from "@rakazo/db";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";

/** The desktop's memory total includes guests in every Space. */
export async function signalComputerStop(
  events: Pick<ThreadEvents, "publishSpaceChange"> | undefined,
  computer: { kind: string; spaceId: string },
): Promise<void> {
  if (!sandboxKindCapabilities(computer.kind).localResources) return;
  await events?.publishSpaceChange?.(computer.spaceId, "computerUpdates");
  await events?.publishSpaceChange?.(deploymentModelChangesScope, "computerUpdates");
}

export async function announceComputerStatus(
  deps: { prisma: PrismaClient; events: ThreadEvents },
  computer: { id: string; spaceId: string; kind: string },
  status: "running" | "suspended",
): Promise<void> {
  if (status === "suspended") await signalComputerStop(deps.events, computer);
  else if (sandboxKindCapabilities(computer.kind).localResources)
    await deps.events?.publishSpaceChange?.(computer.spaceId, "computerUpdates");
  const bots = await deps.prisma.bot.findMany({
    where: { computerId: computer.id },
    select: { id: true, thread: { select: { id: true } } },
  });
  for (const bot of bots) {
    if (!bot.thread) continue;
    await deps.events.append({
      spaceId: computer.spaceId,
      threadId: bot.thread.id,
      botId: bot.id,
      type: "computer.status",
      payload: { status },
    });
  }
}
