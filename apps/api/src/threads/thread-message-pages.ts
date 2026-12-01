import type { MessageAuthor, ThreadMessage, ThreadMessagePage } from "@rakazo/contracts";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import {
  BACKGROUND_RUN_TRIGGERS,
  callIdFromClientNonce,
  isBackgroundInputBlock,
  isBackgroundRunTrigger,
  isPeerReceiptBlocks,
} from "@rakazo/core";
import { messageReplyPreview } from "@rakazo/core/message-quote";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { loadMessageAuthors, storedMessageBlocks } from "@rakazo/db";

type MessageDb = PrismaClient | Prisma.TransactionClient;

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
        include: { replyTo: { select: replySelection } },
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
  while (true) {
    const rows = await prisma.message.findMany({
      where: {
        threadId,
        ...(cursor === undefined ? {} : { seq: { lt: cursor } }),
      },
      orderBy: { seq: "desc" },
      take: pageSize + 1,
      include: { replyTo: { select: replySelection } },
    });
    const hasOlder = rows.length > pageSize;
    const pageRows = rows.slice(0, pageSize).reverse();
    const visibleRows = includePeerRuns ? pageRows : await withoutPeerRunMessages(prisma, pageRows);
    // Web hides receipts client-side, so its receipt-only pages keep scanning.
    // Mobile explicitly retains them and must receive each page for pagination.
    const hasSubstantive = visibleRows.some(
      (row) => !isPeerReceiptBlocks(storedMessageBlocks(row)),
    );
    if (hasSubstantive || includePeerReceipts || !hasOlder || includePeerRuns) {
      return {
        threadId,
        messages: await toThreadMessages(prisma, visibleRows),
        olderCursor: hasOlder ? (pageRows[0]?.seq ?? null) : null,
      };
    }
    cursor = pageRows[0]?.seq;
  }
}

/**
 * A byte budget for a read of a whole history: `room` is what is left, `take` charges a page and
 * throws to stop the read, and `refuse` stops it before a read that could not fit.
 */
export type MessageReadBudget = {
  room(): number;
  take(messages: ThreadMessage[]): void;
  refuse(): never;
};

export async function loadAllMessages(
  prisma: PrismaClient,
  threadId: string,
  pageSize: number,
  budget?: MessageReadBudget,
): Promise<ThreadMessage[]> {
  if (budget) return loadMessagesWithin(prisma, threadId, pageSize, budget);
  const pages: ThreadMessage[][] = [];
  let before: number | undefined;
  do {
    const page = await loadMessagePage(prisma, threadId, before, pageSize, undefined, true);
    pages.push(page.messages);
    before = page.olderCursor ?? undefined;
  } while (before !== undefined);
  return pages.reverse().flat();
}

/** A message's fields besides its blocks, quote, call and author names: keys, ids, seq and date. */
const MESSAGE_FIELDS_BYTES = 1024;
/**
 * What a reply's preview of its parent adds besides the parent's author: 280 characters of text
 * or an attachment's name, then the attachment's name and type (255 characters each, as an
 * artifact keeps them), ids and keys, at 6 bytes a character escaped as JSON. A preview past it
 * is still charged in full once its page is read.
 */
const REPLY_PREVIEW_BYTES = 6 * 1024;

type StoredMessageSize = {
  id: string;
  seq: number;
  /** Its blocks as stored, which never read as more. */
  blocks: number;
  /** As JSON: its quote, call nonce and author's name, and its parent's author's when previewed. */
  fields: number;
  /** It replies to a message of the same thread, so it carries a preview of that one. */
  preview: boolean;
  parentId: string | null;
  /** The blocks of the message it replies to, which a page read loads to make the preview. */
  parentBytes: number;
};

/** The most a stored message comes to as the history holds it. */
function exportedBytes(row: StoredMessageSize): number {
  return MESSAGE_FIELDS_BYTES + row.blocks + row.fields + (row.preview ? REPLY_PREVIEW_BYTES : 0);
}

/**
 * What one page read loads: each row at most as exported, and once each, the message a row
 * replies to unless the read holds that one itself.
 */
class PageRead {
  bytes = 0;
  private readonly rows = new Set<string>();
  private readonly parents = new Map<string, number>();
  constructor(private readonly sizes: readonly StoredMessageSize[]) {}

  /** What the row at `index` would add. */
  cost(index: number): number {
    const row = this.sizes[index];
    if (!row) return 0;
    const parent = this.newParent(row) ? row.parentBytes : 0;
    return exportedBytes(row) - (this.parents.get(row.id) ?? 0) + parent;
  }

  add(index: number) {
    const row = this.sizes[index];
    if (!row) return;
    this.bytes += this.cost(index);
    const parent = this.newParent(row);
    this.rows.add(row.id);
    this.parents.delete(row.id);
    if (parent) this.parents.set(row.parentId!, row.parentBytes);
  }

  private newParent(row: StoredMessageSize): boolean {
    return !!row.parentId && !this.rows.has(row.parentId) && !this.parents.has(row.parentId);
  }
}

/**
 * Pages cut so that no page read loads more than the room left, by what each row comes to at most
 * as exported and the messages they reply to. A reply's parent is loaded to make its preview, so
 * it counts toward the read that loads it, but only the messages read are charged to `budget`:
 * many replies to one long message never each spend its length. A page of `count` reads one row
 * more, to know whether older ones remain, so that row is counted too. The most a message comes
 * to is above what most do, so a history within a few kilobytes of the room may be refused.
 */
async function loadMessagesWithin(
  prisma: PrismaClient,
  threadId: string,
  pageSize: number,
  budget: MessageReadBudget,
): Promise<ThreadMessage[]> {
  const sizes = await prisma.$queryRaw<StoredMessageSize[]>`
    SELECT m.id, m.seq, m."replyToMessageId" AS "parentId",
      octet_length(m.blocks::text)::int AS blocks,
      (coalesce(octet_length(to_json(m."replyQuote")::text), 0)
        + coalesce(octet_length(to_json(m."clientNonce")::text), 0)
        + coalesce(octet_length(to_json(a.name)::text), 0)
        + CASE WHEN r."threadId" = m."threadId"
            THEN coalesce(octet_length(to_json(ra.name)::text), 0) ELSE 0 END)::int AS fields,
      coalesce(r."threadId" = m."threadId", false) AS preview,
      coalesce(octet_length(r.blocks::text), 0)::int AS "parentBytes"
    FROM messages m
    LEFT JOIN messages r ON r.id = m."replyToMessageId"
    LEFT JOIN "user" a ON a.id = m."authorUserId"
    LEFT JOIN "user" ra ON ra.id = r."authorUserId"
    WHERE m."threadId" = ${threadId} ORDER BY m.seq DESC`;
  const pages: ThreadMessage[][] = [];
  let before: number | undefined;
  let at = 0;
  do {
    while (at < sizes.length && before !== undefined && sizes[at]!.seq >= before) at += 1;
    const read = new PageRead(sizes);
    read.add(at);
    read.add(at + 1);
    if (read.bytes > budget.room()) budget.refuse();
    let count = 1;
    while (count < pageSize && at + count + 1 < sizes.length) {
      if (read.bytes + read.cost(at + count + 1) > budget.room()) break;
      read.add(at + count + 1);
      count += 1;
    }
    const page = await loadMessagePage(prisma, threadId, before, count, undefined, true);
    budget.take(page.messages);
    pages.push(page.messages);
    before = page.olderCursor ?? undefined;
  } while (before !== undefined);
  return pages.reverse().flat();
}

async function withoutPeerRunMessages<
  T extends {
    id: string;
    runId: string | null;
    blocks: Prisma.JsonValue;
  },
>(prisma: MessageDb, rows: T[]): Promise<T[]> {
  const runIds = [...new Set(rows.flatMap((row) => (row.runId ? [row.runId] : [])))];
  if (runIds.length === 0) return rows;
  const runs = await prisma.run.findMany({
    where: {
      id: { in: runIds },
      trigger: { in: ["bot_message", ...BACKGROUND_RUN_TRIGGERS] },
    },
    select: { id: true, trigger: true },
  });
  const backgroundRunIds = new Set(
    runs.filter((run) => isBackgroundRunTrigger(run.trigger)).map((r) => r.id),
  );
  const peerRunIds = new Set(
    runs.filter((run) => !backgroundRunIds.has(run.id)).map((run) => run.id),
  );
  return rows.filter((row) => {
    if (!row.runId) return true;
    const blocks = storedMessageBlocks(row);
    if (backgroundRunIds.has(row.runId)) {
      // Ticket work stays off the transcript except existing user-input cards.
      return blocks.some(isBackgroundInputBlock);
    }
    if (!peerRunIds.has(row.runId)) return true;
    // Keep peer receipts (chips), ask cards, and the bot's text, chart, page or attachment reply.
    return blocks.some(
      (block) =>
        block.kind === "bot_message_sent" ||
        block.kind === "bot_message_received" ||
        block.kind === "ask" ||
        block.kind === "text" ||
        block.kind === "chart" ||
        block.kind === "app" ||
        block.kind === "file" ||
        block.kind === "image" ||
        block.kind === "page",
    );
  });
}

type ThreadRunKind = "peer" | "background" | "ordinary";

export function createThreadRunClassifier(prisma: MessageDb) {
  const cache = new Map<string, Promise<ThreadRunKind>>();
  return async (runId: string | undefined): Promise<ThreadRunKind> => {
    if (!runId) return "ordinary";
    let kind = cache.get(runId);
    if (!kind) {
      kind = prisma.run
        .findUnique({ where: { id: runId }, select: { trigger: true } })
        .then((run) => {
          if (run?.trigger === "bot_message") return "peer";
          return isBackgroundRunTrigger(run?.trigger) ? "background" : "ordinary";
        });
      cache.set(runId, kind);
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
          block.kind === "text" ||
          block.kind === "chart" ||
          block.kind === "app" ||
          block.kind === "file" ||
          block.kind === "image" ||
          block.kind === "page"),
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
  replyToMessageId: string | null;
  replyQuote: string | null;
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

async function toThreadMessages(prisma: MessageDb, rows: MessageRow[]): Promise<ThreadMessage[]> {
  const authors = await loadMessageAuthors(
    prisma,
    rows.flatMap((row) => [row.authorUserId, row.replyTo?.authorUserId]),
  );
  return rows.map((row) => toThreadMessage(row, authors));
}

function toThreadMessage(row: MessageRow, authors: Map<string, MessageAuthor>): ThreadMessage {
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
  return {
    id: row.id,
    threadId: row.threadId,
    seq: row.seq,
    role: row.role as ThreadMessage["role"],
    blocks: storedMessageBlocks(row),
    botId: row.botId ?? undefined,
    ...(author ? { author } : {}),
    replyToMessageId: row.replyToMessageId ?? undefined,
    replyQuote: row.replyQuote ?? undefined,
    replyPreview,
    runId: row.runId ?? undefined,
    callId: callIdFromClientNonce(row.clientNonce),
    createdAt: row.createdAt.toISOString(),
  };
}
