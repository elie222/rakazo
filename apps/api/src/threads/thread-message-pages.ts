import type { MessageAuthor, ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import { MessageBlock as MessageBlockSchema, peerReceiptMarksUnread } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  callIdFromClientNonce,
  isBackgroundInputBlock,
  isBackgroundRunTrigger,
  isPeerReceiptBlocks,
  isPeerReplyBlock,
  peerReceiptHasFiles,
  pendingAskRequests,
  visibleTranscriptBlock,
} from "@rakazo/core";
import { messageReplyPreview } from "@rakazo/core/message-quote";
import type { PrismaClient } from "@rakazo/db";
import {
  currentDbContext,
  loadMessageAuthors,
  Prisma,
  storedMessageBlocks,
  storedReplyQuotes,
  withoutPeerRunMessages,
} from "@rakazo/db";

import { exportBatches } from "../http/export-budget.js";

type MessageDb = PrismaClient | Prisma.TransactionClient;

/** Connection cards are standalone messages. Apply the same audience to history and live updates. */
export function canReadThreadBlocks(blocks: unknown, viewerId: string | undefined) {
  if (!Array.isArray(blocks)) return true;
  return !blocks.some(
    (block) =>
      block?.kind === "app_connect" &&
      block.requestedByUserId &&
      block.requestedByUserId !== viewerId,
  );
}

const replySelection = {
  threadId: true,
  role: true,
  botId: true,
  authorUserId: true,
  blocks: true,
} as const;

export async function loadMessagePage(
  prisma: MessageDb,
  threadId: string,
  before: number | undefined,
  pageSize: number,
  around?: { messageId?: string; seq?: number },
  includePeerRuns = false,
  includePeerReceipts = false,
): Promise<ThreadMessagePage> {
  if (around) {
    let targetSeq = around.seq;
    if (targetSeq === undefined && around.messageId) {
      const row = await prisma.message.findFirst({
        where: { id: around.messageId, threadId },
        select: { seq: true },
      });
      targetSeq = row?.seq;
    }
    if (targetSeq !== undefined) {
      const half = Math.floor(pageSize / 2);
      const minSeq = Math.max(0, targetSeq - half);
      const maxSeq = targetSeq + half;
      const rows = await prisma.message.findMany({
        where: { threadId, seq: { gte: minSeq, lte: maxSeq } },
        orderBy: { seq: "asc" },
        take: pageSize,
      });
      const truncated = rows.length >= pageSize;
      const coveredThroughSeq = truncated ? (rows[rows.length - 1]?.seq ?? maxSeq) : maxSeq;
      const first = rows[0];
      const older = first
        ? await prisma.message.findFirst({
            where: { threadId, seq: { lt: first.seq } },
            select: { id: true },
          })
        : null;
      // Peer activity stays out of the normal transcript (including the
      // around target). Full peer history belongs in the bot-messages overlay
      // (includePeerRuns).
      const messages = includePeerRuns ? rows : await withoutPeerRunMessages(prisma, rows);
      return {
        threadId,
        messages: await toThreadMessages(prisma, messages),
        olderCursor: older ? (first?.seq ?? null) : null,
        coveredThroughSeq,
      };
    }
  }

  let cursor = before;
  const carriedReceipts: MessageRow[] = [];
  while (true) {
    const remaining = pageSize - carriedReceipts.length;
    const rows = await prisma.message.findMany({
      where: {
        threadId,
        ...(cursor === undefined ? {} : { seq: { lt: cursor } }),
      },
      orderBy: { seq: "desc" },
      take: pageSize + 1,
    });
    const hasOlder = rows.length > pageSize;
    const pageRows = rows.slice(0, pageSize).reverse();
    const visibleRows = includePeerRuns ? pageRows : await withoutPeerRunMessages(prisma, pageRows);
    const lastOrdinary = visibleRows.findLastIndex(
      (row) => !isPeerReceiptBlocks(storedMessageBlocks(row)),
    );
    const keepPage = includePeerReceipts || includePeerRuns || !hasOlder || lastOrdinary >= 0;
    // Carry saved updates and file deliveries across receipt-only pages without using the
    // viewer's read state, which can change while the chat opens.
    const eligible = keepPage
      ? visibleRows
      : visibleRows.filter((row) => {
          const blocks = storedMessageBlocks(row);
          return peerReceiptMarksUnread(blocks) || peerReceiptHasFiles(blocks);
        });
    const pageStart = Math.max(0, eligible.length - remaining);
    // Include the latest ordinary reply and every receipt after it if carried receipts would
    // push it out of view. The page can grow by at most the number of carried receipts.
    const start = lastOrdinary < 0 ? pageStart : Math.min(pageStart, lastOrdinary);
    const pageMessages = eligible.slice(start);
    if (keepPage || pageMessages.length === remaining) {
      const oldestConsumed = start > 0 ? pageMessages[0] : pageRows[0];
      return {
        threadId,
        messages: await toThreadMessages(prisma, [...pageMessages, ...carriedReceipts.reverse()]),
        olderCursor: hasOlder || start > 0 ? (oldestConsumed?.seq ?? null) : null,
      };
    }
    carriedReceipts.push(...pageMessages.reverse());
    cursor = pageRows[0]?.seq;
  }
}

/** The requests the viewer can still answer, oldest first, wherever they sit in the thread. */
export async function loadOpenRequests(
  prisma: MessageDb,
  threadId: string,
  activeRuns: readonly { id: string; status: string; userId: string }[],
  viewerId: string | undefined,
): Promise<ThreadMessage[]> {
  if (!viewerId) return [];
  const runIds = activeRuns.filter((run) => run.userId === viewerId).map((run) => run.id);
  if (runIds.length === 0) return [];
  const rows = await prisma.message.findMany({
    where: {
      threadId,
      role: "bot",
      runId: { in: runIds },
      OR: ["ask", "tool_question", "computer"].map((kind) => ({
        blocks: { array_contains: [{ kind }] },
      })),
    },
    orderBy: { seq: "asc" },
  });
  const messages = await toThreadMessages(prisma, await withoutPeerRunMessages(prisma, rows));
  const open = new Set(
    pendingAskRequests({ messages, activeRuns }, viewerId).map((request) => request.messageId),
  );
  return messages.filter((message) => open.has(message.id));
}

/** The thread's messages with a card a waiting run still needs answered, oldest first. */
export async function loadWaitingAskMessages(
  prisma: PrismaClient,
  threadId: string,
): Promise<ThreadMessage[]> {
  // A background helper's card sits under the message that started it, as the snapshot finds it.
  const runs = await prisma.run.findMany({
    where: {
      status: "waiting_input",
      OR: [{ threadId }, { trigger: BACKGROUND_HELPER_TRIGGER, sourceMessage: { threadId } }],
    },
    select: { id: true },
  });
  if (runs.length === 0) return [];
  const rows = await prisma.message.findMany({
    where: { threadId, role: "bot", runId: { in: runs.map((run) => run.id) } },
    orderBy: { seq: "asc" },
  });
  return toThreadMessages(
    prisma,
    rows.filter((row) =>
      storedMessageBlocks(row).some((block) => block.kind === "ask" && block.status !== "answered"),
    ),
  );
}

export async function* exportMessagePages(
  prisma: PrismaClient,
  threadId: string,
  pageSize: number,
  { format, signal }: { format: "manifest" | "markdown"; signal?: AbortSignal },
): AsyncGenerator<ThreadMessage[]> {
  const markdown = format === "markdown";
  // Only the complete bot manifest includes reply previews. Markdown never needs parents.
  const quoteBytes = markdown
    ? Prisma.empty
    : Prisma.sql`
    + coalesce(octet_length(m."replyQuotes"::text), 0)
    + coalesce(octet_length(m."replyQuote"), 0) + coalesce(octet_length(parent.blocks::text), 0)`;
  const parentJoin = markdown
    ? Prisma.empty
    : Prisma.sql`
    LEFT JOIN messages parent ON parent.id = m."replyToMessageId" AND parent."threadId" = m."threadId"`;
  let before: number | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const page: { seq: number; bytes: number }[] = await prisma.$queryRaw`
      SELECT m.seq, octet_length(m.blocks::text) ${quoteBytes} AS bytes
      FROM messages m ${parentJoin}
      WHERE m."threadId" = ${threadId}
      ${before === undefined ? Prisma.empty : Prisma.sql`AND m.seq < ${before}`}
      ORDER BY m.seq DESC LIMIT ${pageSize}`;
    signal?.throwIfAborted();
    for (const batch of exportBatches(page)) {
      signal?.throwIfAborted();
      const rows: MessageRow[] = await prisma.message.findMany({
        ...(markdown
          ? {
              select: {
                id: true,
                threadId: true,
                seq: true,
                role: true,
                blocks: true,
                botId: true,
                authorUserId: true,
                runId: true,
                createdAt: true,
              },
            }
          : {}),
        where: { threadId, seq: { in: batch.map((row) => row.seq) } },
        orderBy: { seq: "asc" },
      });
      signal?.throwIfAborted();
      const visible = markdown ? await withoutPeerRunMessages(prisma, rows) : rows;
      signal?.throwIfAborted();
      const messages = await toThreadMessages(prisma, visible, signal);
      signal?.throwIfAborted();
      yield messages;
    }
    if (page.length < pageSize) return;
    before = page.at(-1)!.seq;
  }
}

type ThreadRunKind = "peer" | "background" | "ordinary";

export function createThreadRunClassifier(prisma: MessageDb) {
  const cache = new Map<string, Promise<ThreadRunKind>>();
  return async (runId: string | undefined): Promise<ThreadRunKind> => {
    if (!runId) return "ordinary";
    let kind = cache.get(runId);
    if (!kind) {
      const lookup: Promise<ThreadRunKind> = prisma.run
        .findUnique({ where: { id: runId }, select: { trigger: true } })
        .then((run) => {
          if (run?.trigger === "bot_message") return "peer";
          return isBackgroundRunTrigger(run?.trigger) ? "background" : "ordinary";
        })
        .catch((error) => {
          if (cache.get(runId) === lookup) cache.delete(runId);
          throw error;
        });
      kind = lookup;
      cache.set(runId, lookup);
    }
    return kind;
  };
}

/** Peer-run SSE events that must still reach an open thread (terminals, waits, receipts, asks, text, charts, attachments). */
export function shouldForwardPeerThreadEvent(event: {
  type: string;
  payload: { blocks?: unknown };
}): boolean {
  if (
    event.type === "run.completed" ||
    event.type === "run.failed" ||
    event.type === "run.cancelled" ||
    event.type === "run.waiting_input" ||
    event.type === "computer.takeover.requested"
  ) {
    return true;
  }
  if (event.type !== "thread.message.created" && event.type !== "thread.message.updated") {
    return false;
  }
  const blocks = event.payload.blocks;
  return (
    Array.isArray(blocks) &&
    blocks.some(
      (block) =>
        !!block &&
        typeof block === "object" &&
        "kind" in block &&
        (block.kind === "bot_message_received" ||
          block.kind === "bot_message_sent" ||
          block.kind === "ask" ||
          isPeerReplyBlock(block) ||
          block.kind === "app"),
    )
  );
}

/**
 * A background run's chatter stays off the transcript: no starts, progress, steps,
 * or final text. An open thread still receives the state it needs to answer without
 * a reload — waiting input, computer takeover, and terminal run events — plus the
 * existing user-input cards.
 */
export function shouldForwardBackgroundThreadEvent(event: {
  type: string;
  payload: { blocks?: unknown };
}): boolean {
  if (
    event.type === "run.completed" ||
    event.type === "run.failed" ||
    event.type === "run.cancelled" ||
    event.type === "run.waiting_input" ||
    event.type === "computer.takeover.requested"
  ) {
    return true;
  }
  if (event.type !== "thread.message.created" && event.type !== "thread.message.updated") {
    return false;
  }
  const blocks = event.payload.blocks;
  return Array.isArray(blocks) && blocks.some(isBackgroundInputBlock);
}

type MessageRow = {
  id: string;
  threadId: string;
  seq: number;
  role: string;
  blocks: Prisma.JsonValue;
  botId: string | null;
  authorUserId?: string | null;
  replyToMessageId?: string | null;
  replyQuote?: string | null;
  replyQuotes?: Prisma.JsonValue;
  replyTo?: {
    threadId: string;
    role: string;
    botId: string | null;
    authorUserId?: string | null;
    blocks: Prisma.JsonValue;
  } | null;
  runId: string | null;
  clientNonce?: string | null;
  createdAt: Date;
};

async function toThreadMessages(
  prisma: MessageDb,
  rows: MessageRow[],
  signal?: AbortSignal,
): Promise<ThreadMessage[]> {
  const context = currentDbContext();
  const viewerId = context?.kind === "tenant" ? context.userId : undefined;
  rows = rows.filter((row) => canReadThreadBlocks(row.blocks, viewerId));
  // Resolve same-page reply targets in memory and batch-fetch only off-page parents.
  const rowsById = new Map<string, MessageRow>();
  for (const row of rows) rowsById.set(row.id, row);
  const missingReplyIds = new Set<string>();
  for (const row of rows) {
    if (row.replyTo !== undefined || !row.replyToMessageId) continue;
    if (!rowsById.has(row.replyToMessageId)) missingReplyIds.add(row.replyToMessageId);
  }
  const fetchedParents = new Map<string, NonNullable<MessageRow["replyTo"]>>();
  const firstRow = rows[0];
  if (missingReplyIds.size > 0 && firstRow) {
    const parents = await prisma.message.findMany({
      where: { id: { in: [...missingReplyIds] }, threadId: firstRow.threadId },
      select: { id: true, ...replySelection },
    });
    signal?.throwIfAborted();
    for (const parent of parents) fetchedParents.set(parent.id, parent);
  }
  const resolvedRows = rows.map((row) => {
    if (!row.replyToMessageId) return row;
    const parent =
      row.replyTo ?? rowsById.get(row.replyToMessageId) ?? fetchedParents.get(row.replyToMessageId);
    return {
      ...row,
      replyTo: parent && canReadThreadBlocks(parent.blocks, viewerId) ? parent : null,
    };
  });
  const authors = await loadMessageAuthors(
    prisma,
    resolvedRows.flatMap((row) => [row.authorUserId, row.replyTo?.authorUserId]),
  );
  signal?.throwIfAborted();
  return resolvedRows.map((row) => toThreadMessage(row, authors, viewerId));
}

function toThreadMessage(
  row: MessageRow,
  authors: Map<string, MessageAuthor>,
  viewerId: string | undefined,
): ThreadMessage {
  const parent = row.replyTo?.threadId === row.threadId ? row.replyTo : null;
  const parsed = parent ? MessageBlockSchema.array().safeParse(parent.blocks) : undefined;
  const replyPreview =
    parent && parsed?.success
      ? messageReplyPreview(
          parsed.data,
          parent.role as ThreadMessage["role"],
          parent.botId ?? undefined,
          parent.authorUserId ? authors.get(parent.authorUserId) : undefined,
        )
      : row.replyToMessageId || row.replyQuote != null
        ? null
        : undefined;
  const author = row.authorUserId ? authors.get(row.authorUserId) : undefined;
  const replyQuotes = storedReplyQuotes(row);
  return {
    id: row.id,
    threadId: row.threadId,
    seq: row.seq,
    role: row.role as ThreadMessage["role"],
    blocks: storedMessageBlocks(row).map(visibleTranscriptBlock),
    botId: row.botId ?? undefined,
    ...(author ? { author } : {}),
    replyToMessageId: row.replyToMessageId ?? undefined,
    replyQuote: row.replyQuote ?? undefined,
    ...(replyQuotes.length ? { replyQuotes } : {}),
    replyPreview,
    runId: row.runId ?? undefined,
    ...(viewerId && row.authorUserId === viewerId && row.role === "user" && row.clientNonce
      ? { clientNonce: row.clientNonce }
      : {}),
    callId: callIdFromClientNonce(row.clientNonce),
    createdAt: row.createdAt.toISOString(),
  };
}

// Walk both directions so opening any reply also includes siblings. Ordinary bot answers
// link to their prompt through the run, while explicit replies take precedence.
export async function loadReplyChain(
  prisma: MessageDb,
  threadId: string,
  messageId: string,
  before?: number,
) {
  const size = 50;
  const ids = await prisma.$queryRaw<{ id: string; seq: number }[]>`
    WITH RECURSIVE chain(id) AS (
      SELECT id FROM messages WHERE id = ${messageId} AND "threadId" = ${threadId}
      UNION
      SELECT neighbor.id FROM chain c
      CROSS JOIN LATERAL (
        SELECT parent.id FROM messages m
        LEFT JOIN runs r ON r.id = m."runId" AND m.role = 'bot'
        JOIN messages parent ON parent.id = COALESCE(m."replyToMessageId", r."sourceMessageId")
        WHERE m.id = c.id AND parent."threadId" = ${threadId}
        UNION ALL
        SELECT id FROM messages WHERE "replyToMessageId" = c.id AND "threadId" = ${threadId}
        UNION ALL
        SELECT m.id FROM runs r JOIN messages m ON m."runId" = r.id
        WHERE r."sourceMessageId" = c.id AND m."threadId" = ${threadId}
          AND m.role = 'bot' AND m."replyToMessageId" IS NULL
      ) neighbor
    )
    SELECT m.id, m.seq FROM chain JOIN messages m ON m.id = chain.id
    ${before === undefined ? Prisma.empty : Prisma.sql`WHERE m.seq < ${before}`} ORDER BY m.seq DESC LIMIT ${size + 1}
  `;
  const rows = await prisma.message.findMany({
    where: { threadId, id: { in: ids.slice(0, size).map((row) => row.id) } },
    orderBy: { seq: "asc" },
  });
  const messages = await toThreadMessages(prisma, await withoutPeerRunMessages(prisma, rows));
  // A group prompt can start several runs, even before any of them has saved an answer.
  const runs = await prisma.run.findMany({
    where: { threadId, sourceMessageId: { in: messages.map((m) => m.id) } },
    select: { id: true },
  });
  return {
    messages,
    runIds: runs.map((run) => run.id),
    nextCursor: ids.length > size ? ids[size - 1]!.seq : null,
  };
}
