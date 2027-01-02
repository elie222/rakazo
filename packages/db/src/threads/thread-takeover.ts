import type { RealtimeFanout } from "@rakazo/adapter-kit";
import {
  isPendingTakeoverComputer,
  messagingChannelId,
  takeoverComputerSettledState,
} from "@rakazo/core";
import { draftRecordingsOfLeaseInTransaction } from "../bots/teaching-recordings.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
import { THREAD_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import { publishSpaceChange } from "../spaces/space-changes.js";
import { notifyRealtime } from "./event-stream.js";
import { appendEventInTransaction, transientRunEventsWhere } from "./events.js";
import { changeMessageBlocks, readMessageBlocks } from "./message-blocks.js";
import type { RunLease } from "./messages.js";

export type TakeoverAnswer = "done" | "skipped";

export interface AnswerTakeoverRequestInput {
  spaceId: string;
  botId: string;
  runId: string;
  reason: TakeoverAnswer;
}

export interface ReleaseUserControlInput {
  spaceId: string;
  computerId: string;
  /** The bot whose chat hears of it; none for a lease left without one. */
  botId: string | null;
  leaseId: string;
  reason: "released" | "expired" | "done" | "skipped";
}

export interface PauseRunForTakeover {
  spaceId: string;
  threadId: string;
  botId: string;
  runId: string;
  attemptId: string;
  leaseOwner: string;
  leaseFence: number;
  reason: string;
}

async function hasClaimableMessagingSteering(
  tx: Prisma.TransactionClient,
  botId: string,
  runId: string,
  run: {
    userId: string;
    sourceMessage: { id: string; blocks: unknown } | null;
  },
): Promise<boolean> {
  const source = run.sourceMessage ? readMessageBlocks(run.sourceMessage) : undefined;
  const runChannelId = messagingChannelId(source?.blocks);
  if (source?.intact === false && !runChannelId) return false;
  const pending = await tx.steeringMessage.findMany({
    where: {
      botId,
      runId,
      userId: run.userId,
      originTrigger: "messaging",
      claimedAt: null,
    },
    select: { message: { select: { id: true, blocks: true } } },
  });
  return pending.some(
    (row) => messagingChannelId(readMessageBlocks(row.message).blocks) === runChannelId,
  );
}

export async function pauseRunForTakeover(
  prisma: PrismaClient,
  input: PauseRunForTakeover,
  realtime?: RealtimeFanout,
): Promise<boolean | { continuationRunId: string; waiting?: true }> {
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await lockRows(tx, { threads: input.threadId });
    const run = await tx.run.findUnique({
      where: { id: input.runId },
      select: {
        checkpoint: true,
        userId: true,
        trigger: true,
        sourceMessage: { select: { id: true, blocks: true } },
      },
    });
    const released = run?.checkpoint === "takeover" || run?.checkpoint === "takeover-skipped";
    // A connected-chat reply can attach to the running row while the runtime is preparing the
    // pause. If unconsumed steering for the same conversation is already attached to this run,
    // leave wakeAt due so the screen-restricted continuation starts instead of stalling.
    const pendingSteering =
      !released && run?.trigger === "messaging"
        ? await hasClaimableMessagingSteering(tx, input.botId, input.runId, run)
        : false;
    const paused = await tx.run.updateMany({
      where: {
        id: input.runId,
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        status: "running",
        leaseOwner: input.leaseOwner,
        leaseFence: input.leaseFence,
      },
      data: {
        status: released ? "queued" : "waiting_takeover",
        leaseOwner: null,
        leaseExpiresAt: null,
        checkpoint: released ? run.checkpoint : null,
        wakeAt: released || pendingSteering ? new Date() : null,
      },
    });
    if (paused.count !== 1) return null;

    const attempt = await tx.attempt.updateMany({
      where: {
        id: input.attemptId,
        runId: input.runId,
        fence: input.leaseFence,
        status: "running",
      },
      data: { status: released ? "interrupted" : "waiting_takeover", finishedAt: new Date() },
    });
    if (attempt.count !== 1) throw new Error("Active run attempt was not available to pause");

    // The person can answer while the runtime is still preparing its pause. Keep the
    // answer's checkpoint and continue instead of waiting again.
    if (released) {
      const seq = await settleReleasedTakeoverCardsInTransaction(tx, {
        ...input,
        reason: run.checkpoint === "takeover-skipped" ? "skipped" : "done",
      });
      return { threadId: input.threadId, seq, continuationRunId: input.runId, waiting: false };
    }

    const waitingEvent = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "computer.takeover.requested",
      runId: input.runId,
      payload: {
        reason: input.reason,
        takeoverRequested: true,
        retainedControl: true,
        // Only this person answers Skip or I'm done, so clients show those answers to them alone.
        ...(run?.userId ? { userId: run.userId } : {}),
      },
    });
    await tx.event.deleteMany({
      where: { runId: input.runId, ...transientRunEventsWhere() },
    });
    return {
      threadId: waitingEvent.threadId,
      seq: waitingEvent.seq,
      continuationRunId: pendingSteering ? input.runId : null,
      waiting: Boolean(pendingSteering),
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);

  if (!committed) return false;
  if (committed.seq !== null) {
    await notifyRealtime(realtime, committed.threadId, committed.seq);
  }
  await publishSpaceChange(realtime, input.spaceId, "runs");
  return committed.continuationRunId
    ? {
        continuationRunId: committed.continuationRunId,
        ...(committed.waiting ? { waiting: true as const } : {}),
      }
    : true;
}

/**
 * Answer a run's request for a person (Done or Skip): the waiting run continues from the
 * answer, or a run still preparing its pause picks the answer up. Returns whether it applied.
 */
export async function answerTakeoverRequest(
  prisma: PrismaClient,
  input: AnswerTakeoverRequestInput,
  realtime?: RealtimeFanout,
): Promise<boolean> {
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const run = await tx.run.findFirst({
      where: { id: input.runId, spaceId: input.spaceId, botId: input.botId },
      select: { threadId: true },
    });
    if (!run) return null;
    await lockRows(tx, { threads: run.threadId });
    // Each request is answered once: its card is published before the run pauses and settled by
    // the answer, so a second Done or Skip finds nothing pending and never stamps a later request.
    if (!(await hasPendingTakeoverCard(tx, run.threadId, input.runId))) return null;
    const checkpoint = input.reason === "skipped" ? "takeover-skipped" : "takeover";
    const resumed = await tx.run.updateMany({
      where: { id: input.runId, status: "waiting_takeover" },
      data: { status: "queued", checkpoint },
    });
    // A run still preparing its pause holds its lease; stamping the checkpoint lets it continue.
    const stamped =
      resumed.count === 1
        ? resumed
        : await tx.run.updateMany({
            where: { id: input.runId, status: { in: ["leased", "running"] } },
            data: { checkpoint },
          });
    if (stamped.count !== 1) return null;
    await settleReleasedTakeoverCardsInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: run.threadId,
      botId: input.botId,
      runId: input.runId,
      reason: input.reason,
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: run.threadId,
      botId: input.botId,
      runId: input.runId,
      type: "computer.takeover.released",
      payload: { holder: "none", leaseId: null, reason: input.reason, answered: true },
    });
    return { threadId: event.threadId, seq: event.seq };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!committed) return false;
  await notifyRealtime(realtime, committed.threadId, committed.seq);
  await publishSpaceChange(realtime, input.spaceId, "runs");
  return true;
}

/**
 * Clear a person's control of a computer, if this lease still holds it, and say so in chat. A
 * teaching recording made under the lease ends with it, saved as a draft.
 */
export async function releaseUserControl(
  prisma: PrismaClient,
  input: ReleaseUserControlInput,
  realtime?: RealtimeFanout,
): Promise<boolean> {
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Preserve updatedAt while booting so releasing control mid-boot never invalidates
    // provisionComputer's bootClaim stamp or rejuvenates an abandoned boot.
    const cleared = await tx.$executeRaw`
      UPDATE "computers"
      SET "controlHolder" = 'none',
          "controlLeaseId" = NULL,
          "controlUserId" = NULL,
          "controlLeaseExpiresAt" = NULL,
          "controlBotId" = NULL,
          "updatedAt" = CASE WHEN state = 'booting' THEN "updatedAt" ELSE NOW() END
      WHERE id = ${input.computerId}
        AND "spaceId" = ${input.spaceId}
        AND "controlLeaseId" = ${input.leaseId}
    `;
    if (cleared !== 1) return null;
    const drafted = await draftRecordingsOfLeaseInTransaction(tx, input);
    const notices = drafted.flatMap((ended) =>
      "seq" in ended ? [{ threadId: ended.threadId, seq: ended.seq }] : [],
    );
    const bot = input.botId
      ? await tx.bot.findFirst({
          where: { id: input.botId, spaceId: input.spaceId },
          select: { thread: { select: { id: true } } },
        })
      : null;
    if (input.botId && bot?.thread) {
      const event = await appendEventInTransaction(tx, {
        spaceId: input.spaceId,
        threadId: bot.thread.id,
        botId: input.botId,
        type: "computer.takeover.released",
        payload: { holder: "none", leaseId: input.leaseId, reason: input.reason },
      });
      notices.push({ threadId: event.threadId, seq: event.seq });
    }
    return { notices };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!committed) return false;
  for (const notice of committed.notices) {
    await notifyRealtime(realtime, notice.threadId, notice.seq);
  }
  return true;
}

/**
 * Clear a pending takeover computer card when the run resumes.
 * Release already settles the card; this covers a card that is still pending.
 * No message write and no notify when nothing is pending.
 */
export async function settleReleasedTakeoverCards(
  prisma: PrismaClient,
  input: {
    spaceId: string;
    threadId: string;
    botId: string;
    runId: string;
    reason: unknown;
    lease?: RunLease;
  },
  notify?: (threadId: string, seq: number) => Promise<void>,
): Promise<void> {
  const seq = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await lockRows(tx, { threads: input.threadId });
    return settleReleasedTakeoverCardsInTransaction(tx, input);
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (seq !== null) await notify?.(input.threadId, seq);
}

async function hasPendingTakeoverCard(
  tx: Prisma.TransactionClient,
  threadId: string,
  runId: string,
): Promise<boolean> {
  const messages = await tx.message.findMany({
    where: { threadId, runId, role: "bot" },
    select: { id: true, blocks: true },
  });
  return messages.some((message) =>
    readMessageBlocks(message).blocks.some(isPendingTakeoverComputer),
  );
}

export async function settleReleasedTakeoverCardsInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    spaceId: string;
    threadId: string;
    botId: string;
    runId: string;
    reason: unknown;
    lease?: RunLease;
  },
): Promise<number | null> {
  const messages = await tx.message.findMany({
    where: { threadId: input.threadId, runId: input.runId, role: "bot" },
    select: { id: true, blocks: true },
  });
  let lastSeq: number | null = null;
  const settledState = takeoverComputerSettledState(input.reason);
  for (const message of messages) {
    // Only the card changes: a sibling block a later release does not know stays in the row.
    const edited = changeMessageBlocks(message, (block) =>
      isPendingTakeoverComputer(block) ? { ...block, state: settledState } : block,
    );
    if (!edited) continue;
    await tx.message.update({
      where: { id: message.id },
      data: { blocks: edited.stored },
    });
    const updated = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "thread.message.updated",
      runId: input.runId,
      lease: input.lease,
      payload: { messageId: message.id, role: "bot", blocks: edited.blocks },
    });
    lastSeq = updated.seq;
  }
  return lastSeq;
}
