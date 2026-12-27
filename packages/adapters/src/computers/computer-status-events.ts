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
  computer: {
    id: string;
    spaceId: string;
    kind: string;
    memberBotId?: string | null;
    userId?: string;
  },
  status: "running" | "suspended" | "error",
): Promise<void> {
  if (status === "suspended") await signalComputerStop(deps.events, computer);
  else if (sandboxKindCapabilities(computer.kind).localResources)
    await deps.events?.publishSpaceChange?.(computer.spaceId, "computerUpdates");
  if (computer.memberBotId && computer.userId) {
    const thread = await deps.prisma.thread.findUnique({
      where: {
        memberBotId_memberUserId: {
          memberBotId: computer.memberBotId,
          memberUserId: computer.userId,
        },
      },
      select: { id: true },
    });
    if (thread) {
      await deps.events.append({
        spaceId: computer.spaceId,
        threadId: thread.id,
        botId: computer.memberBotId,
        type: "computer.status",
        payload: { status },
      });
    }
    return;
  }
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
