import type { PrismaClient } from "../database/client.js";
import { cancelActiveRunsByThread } from "../runs/cancel-active-runs.js";
import type { ThreadEvents } from "../threads/events.js";
import { createPendingSteeringRun } from "../threads/thread-steering.js";

/** Whether the account may not sign in or run work. A missing account counts as active. */
export async function accountDeactivated(
  db: Pick<PrismaClient, "user">,
  userId: string,
): Promise<boolean> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { deactivatedAt: true } });
  return Boolean(user?.deactivatedAt);
}

/**
 * Cancels the active runs a deactivated account asked for, one chat at a time, announcing each
 * chat as soon as it commits, and returns how many chats had runs cancelled. Pass `runId` to
 * cancel just that run. Does nothing for an account that is active again. A run already working
 * on a computer sees its cancellation at its next check and releases the computer itself, like
 * any stopped run.
 */
export async function cancelDeactivatedAccountRuns(
  prisma: PrismaClient,
  events: Pick<ThreadEvents, "notify" | "publishSpaceChange">,
  userId: string,
  runId?: string,
): Promise<number> {
  const { threads } = await cancelActiveRunsByThread(prisma, events, {
    where: { userId },
    runId,
    // Reactivation can land between the caller's check and the thread lock.
    stillActive: (tx) => accountDeactivated(tx, userId),
    reason: "account_deactivated",
    beforeEvents: async (tx, threadId, runs) => {
      await tx.steeringMessage.deleteMany({ where: { userId, message: { threadId } } });
      // Teammates' follow-ups that waited behind a cancelled run start now, as they would once
      // it finished; the job reconciler picks the queued run up.
      for (const botId of new Set(runs.map((run) => run.botId))) {
        await createPendingSteeringRun(tx, { spaceId: runs[0]!.spaceId, threadId, botId });
      }
    },
    publishSpaceChange: "per_thread",
  });
  return threads;
}
