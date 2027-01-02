import { ACTIVE_RUN_STATUSES, DAY_MS } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { createRetentionPruner } from "../account/security-events.js";
import type { PrismaClient } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
import { runAsSystem } from "../database/row-security.js";
import {
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "../database/transaction-retry.js";
import { conversationRunsWhere } from "../runs/cancel-runs.js";
import { SCRIPT_RETENTION_MS } from "../threads/code-mode.js";
import { parseRetentionDays } from "./retention-days.js";

const THREAD_PAGE_SIZE = 200;
/** Rows one transaction deletes, so a very old chat is cleared over several short ones. */
const CHUNK_SIZE = 500;

/**
 * Days to keep chat messages, or null to keep them forever (the default). A value that is set but
 * is not a whole number of days is an error, so a typo never leaves history kept while the
 * operator believes it is pruned.
 */
export function chatHistoryRetentionDays(source: NodeJS.ProcessEnv = process.env): number | null {
  return parseRetentionDays(
    "CHAT_HISTORY_RETENTION_DAYS",
    source.CHAT_HISTORY_RETENTION_DAYS,
    null,
  );
}

/**
 * Deletes one chunk of a chat's messages and events older than `cutoff`. Messages go as an
 * unbroken run from the oldest, so what stays is contiguous and history compaction (which
 * refuses a gap) keeps working. Returns how many rows went; 0 when nothing is due or the chat
 * must be left alone, and whether the pins or cart changed.
 */
async function pruneThreadChunk(
  prisma: Pick<PrismaClient, "$transaction">,
  threadId: string,
  cutoff: Date,
) {
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      // A send or a compaction save waits for this commit.
      const [thread] = await lockRows(tx, { threads: threadId }, { mode: "noKeyUpdate" });
      if (!thread) return;
      // A waiting question or takeover is still answered from this chat, helpers' included.
      const active = await tx.run.findFirst({
        where: {
          AND: [conversationRunsWhere(threadId), { status: { in: [...ACTIVE_RUN_STATUSES] } }],
        },
        select: { id: true },
      });
      if (active) return;

      const firstKept = await tx.message.findFirst({
        where: { threadId, createdAt: { gte: cutoff } },
        orderBy: { seq: "asc" },
        select: { seq: true },
      });
      // A message queued behind a run that has not started is still owed a reply: keep it.
      const waiting = await tx.steeringMessage.findFirst({
        where: { claimedAt: null, message: { threadId } },
        orderBy: { message: { seq: "asc" } },
        select: { message: { select: { seq: true } } },
      });
      // Deleting a message deletes the side chats started from it. A side chat is pruned as a chat
      // of its own, so keep its message until that has emptied it.
      const sideChatStart = await tx.message.findFirst({
        where: {
          threadId,
          sideChats: { some: { OR: [{ createdAt: { gte: cutoff } }, { messages: { some: {} } }] } },
        },
        orderBy: { seq: "asc" },
        select: { seq: true },
      });
      const stopAt = Math.min(
        firstKept?.seq ?? Number.POSITIVE_INFINITY,
        sideChatStart?.seq ?? Number.POSITIVE_INFINITY,
        waiting?.message.seq ?? Number.POSITIVE_INFINITY,
      );
      const due = await tx.message.findMany({
        where: { threadId, ...(Number.isFinite(stopAt) ? { seq: { lt: stopAt } } : {}) },
        orderBy: { seq: "asc" },
        take: CHUNK_SIZE,
        select: { id: true, seq: true, clientNonce: true, pinnedAt: true, cartedAt: true },
      });
      // Events repeat message content, so none that could belong to a message that stays goes:
      // only those older than the oldest message left after this chunk (and than the cutoff).
      const oldestKept = (
        await tx.message.aggregate({
          where: { threadId, seq: { gt: due.at(-1)?.seq ?? -1 } },
          _min: { createdAt: true },
        })
      )._min.createdAt;
      const eventsBefore = oldestKept && oldestKept < cutoff ? oldestKept : cutoff;
      const oldEvents = await tx.event.findMany({
        where: { threadId, createdAt: { lt: eventsBefore } },
        orderBy: { seq: "asc" },
        take: CHUNK_SIZE,
        select: { id: true },
      });

      const last = due.at(-1);
      if (last) {
        // A signed delivery stays valid after its message goes, so its nonce must still stop a replay.
        await tx.prunedMessageNonce.createMany({
          data: due.flatMap(({ id, seq, clientNonce }) =>
            clientNonce ? [{ threadId, clientNonce, messageId: id, seq }] : [],
          ),
          skipDuplicates: true,
        });
        await tx.message.deleteMany({ where: { threadId, seq: { lte: last.seq } } });
        // As when a chat is cleared: the cursor sits on the last deleted message, so compaction
        // resumes at the first one left instead of stopping at a gap; the summary, which was
        // written from messages that are going, is dropped; and the generation moves, which
        // refuses a summary being saved from them and keeps a chat at generation 0 from being
        // read as one that predates generations. The messages left are sent as they are until
        // compaction summarizes them again.
        await tx.thread.update({
          where: { id: threadId },
          data: {
            historyCompactedUpToSeq: last.seq,
            historyCompactionSummary: null,
            historyCompactionGeneration: { increment: 1 },
          },
        });
        // As when a chat is cleared: the moved generation retires its saved routine scripts.
        await tx.$executeRaw`UPDATE runs SET "routineScript" = NULL
          WHERE "threadId" = ${threadId} AND "routineScript" IS NOT NULL`;
      }
      if (oldEvents.length > 0)
        await tx.event.deleteMany({ where: { id: { in: oldEvents.map((event) => event.id) } } });
      return {
        removed: due.length + oldEvents.length,
        pinsRemoved: due.some((message) => Boolean(message.pinnedAt)),
        cartRemoved: due.some((message) => Boolean(message.cartedAt)),
      };
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
}

/**
 * Deletes chat messages, and the events that carry their content, older than `retentionDays`
 * from chats with no run in progress. Returns the number of rows deleted. Runs lose only their
 * saved routine script; task prompts, stored files and semantic memory are not touched.
 */
export async function pruneChatHistory(
  prisma: PrismaClient,
  retentionDays: number,
  now = new Date(),
  onChange?: (spaceId: string, kind: "messagePins" | "cart") => void | Promise<void>,
): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  let removed = 0;
  let after = "";
  for (;;) {
    // Chats whose oldest message or oldest event is past the window; one index probe per table.
    const page = await prisma.$queryRaw<Array<{ id: string; spaceId: string }>>`
      SELECT t.id, t."spaceId" FROM threads t
      WHERE t.id > ${after}
        AND (
          (SELECT m."createdAt" FROM messages m WHERE m."threadId" = t.id
           ORDER BY m.seq ASC LIMIT 1) < ${cutoff}::timestamp(3)
          OR (SELECT e."createdAt" FROM events e WHERE e."threadId" = t.id
              ORDER BY e.seq ASC LIMIT 1) < ${cutoff}::timestamp(3)
        )
      ORDER BY t.id LIMIT ${THREAD_PAGE_SIZE}`;
    for (const { id, spaceId } of page) {
      for (;;) {
        // One chat that cannot be pruned (logged) must not stop the chats after it.
        const chunk = await bestEffort(
          `prune chat history of thread ${id}`,
          pruneThreadChunk(prisma, id, cutoff),
        );
        if (!chunk?.removed) break;
        removed += chunk.removed;
        if (chunk.pinsRemoved) await onChange?.(spaceId, "messagePins");
        if (chunk.cartRemoved) await onChange?.(spaceId, "cart");
      }
    }
    const lastId = page.at(-1)?.id;
    if (!lastId || page.length < THREAD_PAGE_SIZE) return removed;
    after = lastId;
  }
}

/** Prunes about once an hour from the reconciler's frequent tick. */
export function createChatHistoryPruner(
  prisma: PrismaClient,
  retentionDays: number | null,
  options: {
    intervalMs?: number;
    now?: () => Date;
    onChange?: (spaceId: string, kind: "messagePins" | "cart") => void | Promise<void>;
  } = {},
): () => Promise<void> {
  return createRetentionPruner(
    "chat.history",
    (at) =>
      runAsSystem("prune chat history", async () => {
        const ttl = Math.min(SCRIPT_RETENTION_MS, (retentionDays ?? 7) * DAY_MS);
        const expired = await prisma.run.updateMany({
          where: {
            codeModeActivity: { not: null },
            createdAt: { lt: new Date(at.getTime() - ttl) },
          },
          data: { codeModeActivity: null },
        });
        return (
          expired.count +
          (retentionDays === null
            ? 0
            : await pruneChatHistory(prisma, retentionDays, at, options.onChange))
        );
      }),
    options,
  );
}
