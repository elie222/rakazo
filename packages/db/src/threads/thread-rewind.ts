import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { ProductEvent } from "@rakazo/contracts";
import { STEP_SCREENSHOT_MIME_TYPES } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, BACKGROUND_HELPER_TRIGGER, ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { THREAD_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import { conversationRunsWhere } from "../runs/cancel-runs.js";
import { mapProductEvent, notifyRealtime } from "./event-stream.js";
import type { ClearThreadInput } from "./events.js";
import { appendEventInTransaction } from "./events.js";
import { rewindThreadReads } from "./thread-reads.js";

export class RewindMessageNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "That message is no longer in this chat.");
    this.name = "RewindMessageNotFoundError";
  }
}

export class RewindDuringRunError extends ClientError {
  constructor() {
    super(
      "CONFLICT",
      "Wait for the reply to finish, or stop it, before clearing the chat from here.",
      "RUN_IN_PROGRESS",
    );
    this.name = "RewindDuringRunError";
  }
}

export interface RewindThreadInput extends ClearThreadInput {
  /** The first message to delete; it and every later message go. */
  messageId: string;
}

export interface RewindThreadResult {
  event: ProductEvent;
  /** Stored files of the deleted replies' kept screenshots, for the caller to remove. */
  removedStorageKeys: string[];
  /** The generation before this rewind moved it, whose conversation memory the caller purges. */
  historyCompactionGeneration: number;
}

/**
 * Deletes one message and everything after it, so the chat goes on from the message before.
 * Refused while any run of the chat is in progress: its reply would land after the cut.
 */
export async function rewindThread(
  prisma: PrismaClient,
  input: RewindThreadInput,
  realtime?: RealtimeFanout,
): Promise<RewindThreadResult> {
  const committed = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    // Group before thread, the order every group writer uses (see lockSpaceGroup).
    if (input.groupId) {
      await tx.$queryRaw`
        SELECT id FROM chat_groups
        WHERE id = ${input.groupId} AND "spaceId" = ${input.spaceId}
        FOR NO KEY UPDATE`;
    }
    const thread = await tx.thread.update({
      where: {
        id: input.threadId,
        spaceId: input.spaceId,
        ...(input.groupId ? { groupId: input.groupId } : { botId: input.botId }),
      },
      // Takes the thread's row lock, as every message writer does; nothing in it changes.
      data: { nextMessageSeq: { increment: 0 } },
      select: {
        historyCompactedUpToSeq: true,
        historyCompactionGeneration: true,
      },
    });
    const from = await tx.message.findFirst({
      where: { id: input.messageId, threadId: input.threadId },
      select: { seq: true, createdAt: true },
    });
    if (!from) throw new RewindMessageNotFoundError();
    const active = await tx.run.findFirst({
      where: {
        spaceId: input.spaceId,
        AND: [conversationRunsWhere(input.threadId), { status: { in: [...ACTIVE_RUN_STATUSES] } }],
      },
      select: { id: true },
    });
    if (active) throw new RewindDuringRunError();

    const deleted = { threadId: input.threadId, seq: { gte: from.seq } };
    // Helpers started from a deleted card lose their hidden histories with it.
    const helperThreadIds = (
      await tx.thread.findMany({
        where: {
          spaceId: input.spaceId,
          runs: { some: { trigger: BACKGROUND_HELPER_TRIGGER, sourceMessage: deleted } },
        },
        select: { id: true },
      })
    ).map((helper) => helper.id);
    const helpers = { threadId: { in: helperThreadIds } };
    // A reply's kept screenshots go with it, unless part of that reply stays.
    const deletedRuns = await tx.message.findMany({
      where: { OR: [deleted, helpers], runId: { not: null } },
      select: { runId: true },
      distinct: ["runId"],
    });
    const keptRuns = await tx.message.findMany({
      where: {
        threadId: input.threadId,
        seq: { lt: from.seq },
        runId: { in: deletedRuns.flatMap((row) => (row.runId ? [row.runId] : [])) },
      },
      select: { runId: true },
      distinct: ["runId"],
    });
    const kept = new Set(keptRuns.map((row) => row.runId));
    const screenshots = await tx.artifact.findMany({
      where: {
        spaceId: input.spaceId,
        mimeType: { in: STEP_SCREENSHOT_MIME_TYPES },
        runId: {
          in: deletedRuns.flatMap((row) => (row.runId && !kept.has(row.runId) ? [row.runId] : [])),
        },
      },
      select: { id: true, storageKey: true },
    });
    if (screenshots.length > 0)
      await tx.artifact.deleteMany({ where: { id: { in: screenshots.map((row) => row.id) } } });

    // Events repeat message content, so the ones from the first deleted message on go too.
    const created = await tx.event.findFirst({
      where: {
        threadId: input.threadId,
        type: "thread.message.created",
        payload: { path: ["messageId"], equals: input.messageId },
      },
      select: { seq: true },
    });
    await tx.message.deleteMany({ where: { OR: [deleted, helpers] } });
    await tx.event.deleteMany({
      where: {
        OR: [
          {
            threadId: input.threadId,
            ...(created ? { seq: { gte: created.seq } } : { createdAt: { gte: from.createdAt } }),
          },
          helpers,
        ],
      },
    });
    await tx.thread.updateMany({
      where: { id: { in: helperThreadIds }, historyCompactionSummary: { not: null } },
      data: { historyCompactionSummary: null, historyCompactionGeneration: { increment: 1 } },
    });
    await rewindThreadReads(tx, input.threadId, from.seq);

    // The next message takes the first deleted seq, so the history stays one unbroken run that
    // compaction and read state can count. The generation moves so memory learned from the
    // deleted turns is purged and a summary being saved from them is refused.
    const summaryCoversCut =
      thread.historyCompactedUpToSeq !== null && from.seq <= thread.historyCompactedUpToSeq;
    let compaction: Prisma.ThreadUpdateInput = {};
    if (summaryCoversCut) {
      // As history retention does: the cursor sits just before the first message left, and
      // what is left is sent as it is until compaction summarizes it again.
      const firstKept = await tx.message.findFirst({
        where: { threadId: input.threadId },
        orderBy: { seq: "asc" },
        select: { seq: true },
      });
      const cursor = (firstKept?.seq ?? from.seq) - 1;
      compaction = {
        historyCompactedUpToSeq: cursor >= 0 ? cursor : null,
        historyCompactionSummary: null,
        historyCompactionRetryAfterSeq: null,
      };
    }
    await tx.thread.update({
      where: { id: input.threadId },
      data: {
        nextMessageSeq: from.seq,
        historyCompactionGeneration: { increment: 1 },
        ...compaction,
      },
    });
    const now = new Date();
    if (input.groupId) {
      await tx.chatGroup.update({ where: { id: input.groupId }, data: { updatedAt: now } });
    } else {
      await tx.bot.update({
        where: { id: input.botId, spaceId: input.spaceId },
        data: { updatedAt: now },
      });
    }
    const event = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "thread.rewound",
      payload: { fromSeq: from.seq },
    });
    return {
      event,
      historyCompactionGeneration: thread.historyCompactionGeneration,
      removedStorageKeys: screenshots.map((row) => row.storageKey),
    };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  await notifyRealtime(realtime, committed.event.threadId, committed.event.seq);
  return {
    event: mapProductEvent(committed.event),
    historyCompactionGeneration: committed.historyCompactionGeneration,
    removedStorageKeys: committed.removedStorageKeys,
  };
}
