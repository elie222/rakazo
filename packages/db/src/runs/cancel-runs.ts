import { BACKGROUND_HELPER_TRIGGER, runStatusSources } from "@rakazo/core";
import type { Prisma } from "../database/client.js";
import { clearEndedRunState } from "./run-secrets.js";

/**
 * The caller selects authorized runs and owns the surrounding transaction and cleanup. Returns
 * the runs this cancelled: one that finished after the caller's read keeps its outcome.
 */
export async function cancelRunsInTransaction<
  Run extends { id: string; taskId: string; userId: string; spaceId: string },
>(
  tx: Pick<
    Prisma.TransactionClient,
    "run" | "attempt" | "task" | "externalEffect" | "secret" | "message"
  >,
  runs: ReadonlyArray<Run>,
  cancelledAt: Date,
): Promise<Run[]> {
  if (runs.length === 0) return [];
  const cancelledIds = new Set(
    (
      await tx.run.updateManyAndReturn({
        where: { id: { in: runs.map((run) => run.id) }, status: runStatusSources("cancelled") },
        data: {
          status: "cancelled",
          completedAt: cancelledAt,
          leaseOwner: null,
          leaseExpiresAt: null,
        },
        select: { id: true },
      })
    ).map((run) => run.id),
  );
  const cancelled = runs.filter((run) => cancelledIds.has(run.id));
  if (cancelled.length === 0) return [];
  const runIds = cancelled.map((run) => run.id);
  await clearEndedRunState(tx, runIds);
  await tx.attempt.updateMany({
    where: { runId: { in: runIds }, status: "running" },
    data: { status: "cancelled", finishedAt: cancelledAt },
  });
  await tx.task.updateMany({
    where: { id: { in: cancelled.map((run) => run.taskId) } },
    data: { status: "cancelled" },
  });
  return cancelled;
}

/** Work in a conversation, including delegates whose execution history lives elsewhere. */
export function conversationRunsWhere(threadId: string): Prisma.RunWhereInput {
  return {
    OR: [{ threadId }, { trigger: BACKGROUND_HELPER_TRIGGER, sourceMessage: { threadId } }],
  };
}

/** Clearing messages also deletes the side chats anchored to them and cancels their helpers. */
export async function runsForChatClear(
  tx: Prisma.TransactionClient,
  input: { threadId: string; spaceId: string },
) {
  const sideChats = await tx.thread.findMany({
    where: { sideChatOfMessage: { threadId: input.threadId } },
    select: { id: true },
  });
  const threadIds = [input.threadId, ...sideChats.map(({ id }) => id)];
  const activeRuns = await tx.run.findMany({
    where: {
      spaceId: input.spaceId,
      OR: threadIds.flatMap((id) => conversationRunsWhere(id).OR ?? []),
      status: { in: ["queued", "leased", "running", "waiting_input", "waiting_takeover"] },
    },
    select: { id: true, taskId: true, userId: true, spaceId: true },
  });
  return { threadIds, activeRuns };
}
