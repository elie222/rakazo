import { ACTIVE_RUN_STATUSES } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  cancelRunsInTransaction,
  clearEndedRunState,
  draftRecordingsOfLeaseInTransaction,
  expireComputerExecutionLeases,
  runWithWarmContentKeys,
} from "@rakazo/db";

export function releasedComputerLease() {
  return {
    controlHolder: "none" as const,
    controlLeaseId: null,
    controlUserId: null,
    controlLeaseExpiresAt: null,
    controlBotId: null,
  };
}

/**
 * Cancels a bot's active runs, checkpoints, waiting secrets, and computer leases inside one
 * transaction while warming Space content keys outside the transaction budget.
 */
export function cancelActiveRunsForDestroy(
  prisma: PrismaClient,
  bot: { id: string; spaceId: string },
): Promise<string[]> {
  return runWithWarmContentKeys(
    prisma,
    bot.spaceId,
    () =>
      prisma.$transaction(async (tx) => {
        const cancelled = await tx.run.updateManyAndReturn({
          where: { botId: bot.id, status: { in: [...ACTIVE_RUN_STATUSES] } },
          data: { status: "cancelled", completedAt: new Date() },
          select: { id: true },
        });
        const ids = cancelled.map((run) => run.id);
        if (ids.length === 0) return [];
        await clearEndedRunState(tx, ids);
        await expireComputerExecutionLeases(tx, { botId: bot.id, runId: { in: ids } });
        return ids;
      }),
    { forReads: true },
  );
}

/**
 * Archives a bot and cancels every eligible active run inside one guarded transaction attempt,
 * re-querying active runs on each attempt so work admitted during key warmup is cancelled too.
 */
export function archiveBotInTransaction(
  prisma: PrismaClient,
  bot: { id: string; spaceId: string; archivedAt: Date | null },
  dedicatedId: string | undefined,
  options: { keepRunId?: string; preloadKeys: boolean },
) {
  const activeRunsWhere = {
    botId: bot.id,
    status: { in: [...ACTIVE_RUN_STATUSES] },
    ...(options.keepRunId ? { id: { not: options.keepRunId } } : {}),
  };
  return runWithWarmContentKeys(
    prisma,
    bot.spaceId,
    () =>
      prisma.$transaction(async (tx) => {
        const now = new Date();
        const runsToCancel = await tx.run.findMany({
          where: activeRunsWhere,
          select: { id: true, taskId: true, userId: true, spaceId: true },
        });
        const cancelled = await cancelRunsInTransaction(tx, runsToCancel, now);
        // The routines that were on are marked, so restoring the bot turns the same ones back on.
        await tx.routine.updateMany({
          where: { botId: bot.id, active: true },
          data: { resumeOnRestore: true },
        });
        await tx.routine.updateMany({
          where: { botId: bot.id },
          data: { active: false, nextRunAt: null },
        });
        // The asking run keeps its computer lease until it ends, so its heartbeat does not abort it.
        await expireComputerExecutionLeases(tx, {
          botId: bot.id,
          ...(options.keepRunId ? { runId: { not: options.keepRunId } } : {}),
        });
        // Archiving ends a person's control of the bot's screen, and the recording made under it.
        const held = await tx.computer.findMany({
          where: { controlBotId: bot.id, controlLeaseId: { not: null } },
          select: { spaceId: true, controlLeaseId: true },
        });
        await tx.computer.updateMany({
          where: { controlBotId: bot.id },
          data: releasedComputerLease(),
        });
        for (const { spaceId, controlLeaseId } of held) {
          await draftRecordingsOfLeaseInTransaction(tx, { spaceId, leaseId: controlLeaseId! });
        }
        if (dedicatedId) {
          await tx.computer.updateMany({
            where: { id: dedicatedId, state: { notIn: ["running", "quarantined"] } },
            data: { state: "stopped" },
          });
        }
        await tx.bot.update({
          where: { id: bot.id },
          data: { archivedAt: bot.archivedAt ?? now, pinned: false },
        });
        return cancelled;
      }),
    { forReads: true, preload: options.preloadKeys },
  );
}
