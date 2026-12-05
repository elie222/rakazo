import type { PrismaClient, ThreadEvents } from "@rakazo/db";

export async function announceComputerStatus(
  deps: { prisma: PrismaClient; events: ThreadEvents },
  computer: { id: string; spaceId: string },
  status: "running" | "suspended",
): Promise<void> {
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
  // Sleep stores no new reading, so open meters read again and get none.
  if (status === "suspended") {
    await deps.events.publishSpaceChange?.(computer.spaceId, "computerLoad");
  }
}
