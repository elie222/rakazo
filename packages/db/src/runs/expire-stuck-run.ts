import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import type { ExpirableWaitStatus } from "@rakazo/core";
import { ACTIVE_RUN_STATUSES, stuckWorkStatusMessage, waitExpireAfterMs } from "@rakazo/core";
import { expireComputerExecutionLeases } from "../computers/computers.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { TransactionConflictError, withTransactionRetry } from "../database/transaction-retry.js";
import { publishSpaceChange } from "../spaces/space-changes.js";
import { notifyRealtime } from "../threads/event-stream.js";
import {
  appendEventInTransaction,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  transientRunEventsWhere,
} from "../threads/events.js";
import { createThreadMessageInTransaction } from "../threads/messages.js";
import { createPendingSteeringRun, discardAnsweredSteering } from "../threads/thread-steering.js";
import { settleReleasedTakeoverCardsInTransaction } from "../threads/thread-takeover.js";
import { clearEndedRunState } from "./run-secrets.js";

export interface ExpireStuckRunInput {
  runId: string;
  threadId: string;
  status: ExpirableWaitStatus;
  /** Episode clock. A newer claim or answer changes updatedAt and must win. */
  updatedAt: Date;
  now: Date;
  /** Automatic cleanup must age queued runs from their scheduled wake time. */
  respectScheduledWake?: boolean;
}

export interface ExpireStuckRunResult {
  seq: number;
  continuationRunId: string | null;
}

/**
 * Cancel one aged queued run or human wait. Sets `error` to the status line so
 * a stuck cancel can be told from a user stop, which leaves error empty.
 * Returns null when the row already moved on, or when the user has taken the screen
 * for a takeover wait: handing the screen back or its expiry resumes that run.
 */
export async function expireStuckRun(
  tx: Prisma.TransactionClient,
  input: ExpireStuckRunInput,
): Promise<ExpireStuckRunResult | null> {
  // Serialize thread writers without blocking a page action referencing this thread
  // while it waits for the routine claimed by the expiring tick.
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR NO KEY UPDATE`;
  const current = await tx.run.findUnique({
    where: { id: input.runId },
    select: { status: true, updatedAt: true, wakeAt: true, spaceId: true, botId: true },
  });
  // Re-read so the fence uses the same timestamp precision Prisma just loaded.
  if (
    !current ||
    current.status !== input.status ||
    current.updatedAt.getTime() !== input.updatedAt.getTime()
  ) {
    return null;
  }
  if (
    input.respectScheduledWake &&
    input.status === "queued" &&
    current.wakeAt &&
    current.wakeAt.getTime() + waitExpireAfterMs() > input.now.getTime()
  ) {
    return null;
  }
  if (input.status === "waiting_takeover" && (await userHasTakeoverScreen(tx, input.runId))) {
    return null;
  }
  // Settled while the run can still write its history: the card asking for the screen would
  // otherwise keep offering buttons for a run that ended. The thread lock keeps the run waiting.
  if (input.status === "waiting_takeover") {
    await settleReleasedTakeoverCardsInTransaction(tx, {
      spaceId: current.spaceId,
      threadId: input.threadId,
      botId: current.botId,
      runId: input.runId,
      reason: "expired",
    });
  }
  const cancelled = await tx.run.updateMany({
    where: { id: input.runId, status: input.status, updatedAt: current.updatedAt },
    data: {
      status: "cancelled",
      error: stuckWorkStatusMessage(input.status),
      completedAt: input.now,
      leaseOwner: null,
      leaseExpiresAt: null,
    },
  });
  if (cancelled.count !== 1) {
    // A worker claimed the run after the read above; undo the card and read the run again.
    if (input.status === "waiting_takeover") {
      throw new TransactionConflictError("The takeover wait changed while it expired");
    }
    return null;
  }
  await clearEndedRunState(tx, [input.runId]);

  await tx.attempt.updateMany({
    where: {
      runId: input.runId,
      status: { in: ["running", "waiting_input", "waiting_takeover"] },
    },
    data: { status: "cancelled", finishedAt: input.now },
  });

  const run = await tx.run.findUniqueOrThrow({
    where: { id: input.runId },
    select: { spaceId: true, threadId: true, botId: true, taskId: true },
  });
  const sibling = await tx.run.findFirst({
    where: {
      taskId: run.taskId,
      id: { not: input.runId },
      status: { in: [...ACTIVE_RUN_STATUSES] },
    },
    select: { id: true },
  });
  if (!sibling) {
    await tx.task.updateMany({
      where: { id: run.taskId },
      data: { status: "cancelled" },
    });
  }

  const text = stuckWorkStatusMessage(input.status);
  const blocks: MessageBlock[] = [{ kind: "meta", text }];
  // This notice belongs to the transcript even when the cancelled run is hidden.
  const message = await createThreadMessageInTransaction(tx, {
    threadId: run.threadId,
    role: "system",
    blocks,
    botId: run.botId,
    markUnread: true,
  });
  await appendEventInTransaction(tx, {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    type: "thread.message.created",
    payload: { messageId: message.id, role: "system", blocks },
  });
  const cancelledEvent = await appendEventInTransaction(tx, {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    type: "run.cancelled",
    runId: input.runId,
    payload: {},
  });
  await tx.event.deleteMany({
    where: { runId: input.runId, ...transientRunEventsWhere() },
  });
  await expireComputerExecutionLeases(tx, { runId: input.runId });
  await discardAnsweredSteering(tx, { threadId: run.threadId, runId: input.runId });
  await tx.steeringMessage.updateMany({
    where: { runId: input.runId, message: { threadId: run.threadId } },
    data: { runId: null, claimedAt: null },
  });
  const continuationRunId = await createPendingSteeringRun(tx, {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
  });
  return { seq: cancelledEvent.seq, continuationRunId };
}

/**
 * End takeover waits that hold up other work for their bot. Each ends through the stuck-work
 * cancel, so the thread gets the same status line, and a wait the user is on the screen for
 * stays. Returns how many ended.
 */
export async function endTakeoverWaits(
  prisma: PrismaClient,
  runIds: string[],
  realtime?: RealtimeFanout,
): Promise<number> {
  const waits = await prisma.run.findMany({
    where: { id: { in: runIds }, status: "waiting_takeover" },
    select: { id: true, spaceId: true, threadId: true, updatedAt: true },
  });
  let ended = 0;
  for (const wait of waits) {
    const expired = await withTransactionRetry(() =>
      prisma.$transaction(
        (tx) =>
          expireStuckRun(tx, {
            runId: wait.id,
            threadId: wait.threadId,
            status: "waiting_takeover",
            updatedAt: wait.updatedAt,
            now: new Date(),
          }),
        THREAD_LOCK_TRANSACTION_OPTIONS,
      ),
    );
    if (!expired) continue;
    ended += 1;
    await notifyRealtime(realtime, wait.threadId, expired.seq);
    await publishSpaceChange(realtime, wait.spaceId, "runs");
  }
  return ended;
}

/**
 * Whether the person the run asked has taken the screen the run works on: in a member's private
 * chat, their own computer's. Any lease of theirs still on the row counts, even an expired one or
 * one mid-release: they may still be finishing the step the run waits on, so it is not cancelled
 * under them. Locks the computer row, so a concurrent takeover
 * grant either lands first and is seen here, or waits for this cancel.
 */
async function userHasTakeoverScreen(
  tx: Prisma.TransactionClient,
  runId: string,
): Promise<boolean> {
  const [computer] = await tx.$queryRaw<
    Array<{
      botId: string;
      userId: string;
      controlBotId: string | null;
      controlLeaseId: string | null;
      controlUserId: string | null;
      computerUserId: string;
    }>
  >`
    SELECT r."botId", r."userId", c."controlBotId", c."controlLeaseId", c."controlUserId",
      c."userId" AS "computerUserId"
    FROM runs r
    JOIN bots b ON b.id = r."botId"
    JOIN threads t ON t.id = r."threadId"
    LEFT JOIN messages sm ON sm.id = r."sourceMessageId" AND t."helperBotId" IS NOT NULL
    LEFT JOIN threads st ON st.id = sm."threadId"
    LEFT JOIN computers m ON b."conversationMode" = 'private' AND m.scope = 'member'
      AND m."memberBotId" = b.id AND m."userId" = COALESCE(t."memberUserId", st."memberUserId")
    JOIN computers c ON c.id = COALESCE(m.id, b."computerId")
    WHERE r.id = ${runId}
    FOR UPDATE OF c`;
  // Only the person the run asked counts: another member on the screen is not doing its step.
  return Boolean(
    computer?.controlLeaseId &&
      computer.controlBotId === computer.botId &&
      (computer.controlUserId ?? computer.computerUserId) === computer.userId,
  );
}
