import type {
  MessageAuthor,
  MessageBlock,
  ThreadMessage,
  ThreadMessagePage,
} from "@rakazo/contracts";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  BACKGROUND_RUN_TRIGGERS,
  callIdFromClientNonce,
  isBackgroundInputBlock,
  isBackgroundRunTrigger,
  isBotProseBlock,
  isChildBotAnnouncement,
  isDeliveryMessage,
  isPeerInputBlock,
  isPeerReceiptBlocks,
  isPeerReplyBlock,
  isUnreadSubstantiveMessage,
  isVisibleTranscriptMessage,
  startsPeerWork,
} from "@rakazo/core";
import { messageReplyPreview } from "@rakazo/core/message-quote";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { loadMessageAuthors, storedMessageBlocks, storedReplyQuotes } from "@rakazo/db";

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

const UNREAD_SUMMARY_BATCH_SIZE = 50;
const UNREAD_SUMMARY_MAX_BATCHES = 20;

const unreadSummarySelect = {
  id: true,
  seq: true,
  role: true,
  botId: true,
  runId: true,
  authorUserId: true,
  replyToMessageId: true,
  replyQuotes: true,
  blocks: true,
} as const;

type UnreadSummaryRow = {
  id: string;
  seq: number;
  role: string;
  botId: string | null;
  runId: string | null;
  authorUserId: string | null;
  replyToMessageId: string | null;
  replyQuotes: Prisma.JsonValue | null;
  blocks: Prisma.JsonValue;
};

function unreadCandidate(
  row: UnreadSummaryRow,
  blocks: readonly MessageBlock[],
  authors?: ReadonlyMap<string, MessageAuthor | undefined>,
) {
  const author = row.authorUserId
    ? authors
      ? authors.get(row.authorUserId)
      : { id: row.authorUserId, name: "" }
    : undefined;
  return {
    role: row.role,
    author,
    blocks,
    replyToMessageId: row.replyToMessageId,
    replyQuotes: storedReplyQuotes(row),
  };
}

function isFoldablePeerReply(
  row: Pick<UnreadSummaryRow, "role" | "runId">,
  blocks: readonly MessageBlock[],
  peerRunIds: ReadonlySet<string>,
): boolean {
  if (!row.runId || row.role !== "bot" || !peerRunIds.has(row.runId)) return false;
  return (
    !blocks.some(
      (block) =>
        isPeerInputBlock(block) ||
        ((block.kind === "text" || block.kind === "steps") && block.peerInline === true),
    ) && blocks.some((block) => isPeerReplyBlock(block) || block.kind === "app")
  );
}

function filterVisibleRunRows<
  T extends { id: string; runId: string | null; blocks: Prisma.JsonValue },
>(rows: readonly T[], backgroundRunIds: ReadonlySet<string>, peerRunIds: ReadonlySet<string>): T[] {
  return rows.filter((row) => {
    if (!row.runId) return true;
    const blocks = storedMessageBlocks(row);
    if (backgroundRunIds.has(row.runId)) {
      // Ticket work stays off the transcript except existing user-input cards.
      return blocks.some(isBackgroundInputBlock);
    }
    if (!peerRunIds.has(row.runId)) return true;
    // Keep peer receipts (chips), ask cards, and the bot's reply content.
    return blocks.some(
      (block) =>
        block.kind === "bot_message_sent" ||
        block.kind === "bot_message_received" ||
        block.kind === "ask" ||
        isPeerReplyBlock(block) ||
        block.kind === "app",
    );
  });
}

async function hasVisibleMessageAtOrBefore(
  prisma: MessageDb,
  threadId: string,
  maxSeq: number,
  boundaryProseBotId?: string | null,
): Promise<"found" | "exhausted" | "truncated"> {
  let cursor = maxSeq;
  let canFoldBoundaryBot = boundaryProseBotId !== undefined;
  for (let batch = 0; batch < UNREAD_SUMMARY_MAX_BATCHES; batch += 1) {
    const rows = await prisma.message.findMany({
      where: { threadId, seq: { lte: cursor } },
      orderBy: { seq: "desc" },
      take: UNREAD_SUMMARY_BATCH_SIZE,
      select: unreadSummarySelect,
    });
    if (rows.length === 0) return "exhausted";
    const visibleRows = await withoutPeerRunMessages(prisma, rows);
    for (const row of visibleRows) {
      const blocks = storedMessageBlocks(row);
      if (isDeliveryMessage(blocks)) continue;
      if (isVisibleTranscriptMessage(unreadCandidate(row, blocks))) {
        if (
          canFoldBoundaryBot &&
          isChildBotAnnouncement({ role: row.role, blocks }) &&
          row.botId === boundaryProseBotId
        ) {
          continue;
        }
        return "found";
      }
      if (canFoldBoundaryBot && (row.role !== "bot" || row.botId !== boundaryProseBotId)) {
        canFoldBoundaryBot = false;
      }
    }
    if (rows.length < UNREAD_SUMMARY_BATCH_SIZE) return "exhausted";
    cursor = rows[rows.length - 1]!.seq - 1;
  }
  return "truncated";
}

/**
 * Finds the first substantive visible unread message after `unreadAfterSeq` for `userId`.
 * Matches client transcript folding (`foldPeerReplies`, `projectBotMentions`,
 * `unreadDividerMessageId`) and returns `undefined` when scan bounds truncate before certainty
 * so clients keep U7 in-page fallback.
 */
export async function findFirstUnreadMessageId(
  prisma: MessageDb,
  threadId: string,
  unreadAfterSeq: number,
  userId: string,
): Promise<string | null | undefined> {
  let cursor = unreadAfterSeq;
  let firstUnread: { id: string; seq: number } | null = null;
  let hasEarlierVisible = false;
  let forwardTruncated = false;
  let boundaryCheckOpen = true;
  let boundaryBotId: string | null | undefined;
  let boundaryProseBotId: string | null | undefined;

  const knownPeerRunIds = new Set<string>();
  const checkedPeerMarkerRuns = new Set<string>();
  const foldedPeerRunIds = new Set<string>();
  const knownAuthors = new Map<string, MessageAuthor | undefined>();
  let pendingMentions: Array<{ id: string; seq: number; botId: string | null }> = [];

  for (let batch = 0; batch < UNREAD_SUMMARY_MAX_BATCHES; batch += 1) {
    const rows = await prisma.message.findMany({
      where: { threadId, seq: { gt: cursor } },
      orderBy: { seq: "asc" },
      take: UNREAD_SUMMARY_BATCH_SIZE,
      select: unreadSummarySelect,
    });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.seq;

    const { backgroundRunIds, peerRunIds } = await classifyRunIds(prisma, rows);
    for (const runId of peerRunIds) knownPeerRunIds.add(runId);

    const visibleRows = filterVisibleRunRows(rows, backgroundRunIds, peerRunIds);
    const decoded = visibleRows.map((row) => ({ row, blocks: storedMessageBlocks(row) }));
    const unresolvedPeerRuns = new Set<string>();
    const missingAuthors = new Set<string>();

    for (const { row, blocks } of decoded) {
      if (row.runId && startsPeerWork({ replyToMessageId: row.replyToMessageId, blocks })) {
        foldedPeerRunIds.add(row.runId);
        checkedPeerMarkerRuns.add(row.runId);
      } else if (
        row.runId &&
        !checkedPeerMarkerRuns.has(row.runId) &&
        isFoldablePeerReply(row, blocks, knownPeerRunIds)
      ) {
        unresolvedPeerRuns.add(row.runId);
      }
      if (
        row.role === "user" &&
        row.authorUserId &&
        row.authorUserId !== userId &&
        !knownAuthors.has(row.authorUserId)
      ) {
        missingAuthors.add(row.authorUserId);
      }
    }

    if (unresolvedPeerRuns.size > 0) {
      const markers = await prisma.message.findMany({
        where: { threadId, runId: { in: [...unresolvedPeerRuns] }, seq: { lte: cursor } },
        select: { runId: true, replyToMessageId: true, blocks: true },
      });
      for (const marker of markers) {
        if (
          marker.runId &&
          startsPeerWork({
            replyToMessageId: marker.replyToMessageId,
            blocks: storedMessageBlocks({ id: marker.runId, blocks: marker.blocks }),
          })
        ) {
          foldedPeerRunIds.add(marker.runId);
        }
      }
      for (const runId of unresolvedPeerRuns) checkedPeerMarkerRuns.add(runId);
    }

    if (missingAuthors.size > 0) {
      const authorIds = [...missingAuthors];
      const loaded = await loadMessageAuthors(prisma, authorIds);
      for (const id of authorIds) knownAuthors.set(id, loaded.get(id));
    }

    for (const { row, blocks } of decoded) {
      if (
        isDeliveryMessage(blocks) ||
        (row.runId &&
          foldedPeerRunIds.has(row.runId) &&
          isFoldablePeerReply(row, blocks, knownPeerRunIds))
      ) {
        continue;
      }

      if (boundaryCheckOpen) {
        boundaryBotId ??= row.role === "bot" ? row.botId : undefined;
        if (row.role !== "bot" || row.botId !== boundaryBotId) {
          boundaryCheckOpen = false;
        } else if (blocks.some(isBotProseBlock)) {
          boundaryProseBotId = boundaryBotId;
          boundaryCheckOpen = false;
        }
      }

      if (pendingMentions.length > 0) {
        if (row.role !== "bot" || row.botId !== pendingMentions[0]!.botId) {
          firstUnread = pendingMentions[0]!;
          pendingMentions = [];
          break;
        }
        if (blocks.some(isBotProseBlock)) {
          pendingMentions = [];
          if (firstUnread !== null) break;
        }
      }

      if (firstUnread !== null) continue;
      if (isChildBotAnnouncement({ role: row.role, blocks })) {
        pendingMentions.push({ id: row.id, seq: row.seq, botId: row.botId });
        continue;
      }

      const candidate = unreadCandidate(row, blocks, knownAuthors);
      if (isUnreadSubstantiveMessage(candidate, userId)) {
        firstUnread = { id: row.id, seq: row.seq };
        if (pendingMentions.length === 0) break;
      } else if (pendingMentions.length === 0 && isVisibleTranscriptMessage(candidate)) {
        hasEarlierVisible = true;
      }
    }

    if (
      (firstUnread !== null && pendingMentions.length === 0) ||
      rows.length < UNREAD_SUMMARY_BATCH_SIZE
    ) {
      break;
    }
    if (batch === UNREAD_SUMMARY_MAX_BATCHES - 1) forwardTruncated = true;
  }

  if (!forwardTruncated && pendingMentions.length > 0) {
    firstUnread = pendingMentions[0]!;
    pendingMentions = [];
  }
  if (forwardTruncated && (firstUnread === null || pendingMentions.length > 0)) {
    return undefined;
  }
  if (firstUnread === null) return null;
  if (!hasEarlierVisible) {
    if (unreadAfterSeq < 0) return null;
    const earlier = await hasVisibleMessageAtOrBefore(
      prisma,
      threadId,
      unreadAfterSeq,
      boundaryProseBotId,
    );
    if (earlier === "exhausted") return null;
    if (earlier === "truncated") return undefined;
  }
  return firstUnread.id;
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
    include: { replyTo: { select: replySelection } },
  });
  return toThreadMessages(
    prisma,
    rows.filter((row) =>
      storedMessageBlocks(row).some((block) => block.kind === "ask" && block.status !== "answered"),
    ),
  );
}

export async function loadAllMessages(
  prisma: PrismaClient,
  threadId: string,
  pageSize: number,
  { includePeerRuns = true }: { includePeerRuns?: boolean } = {},
): Promise<ThreadMessage[]> {
  const pages: ThreadMessage[][] = [];
  let before: number | undefined;
  do {
    const page = await loadMessagePage(
      prisma,
      threadId,
      before,
      pageSize,
      undefined,
      includePeerRuns,
    );
    pages.push(page.messages);
    before = page.olderCursor ?? undefined;
  } while (before !== undefined);
  return pages.reverse().flat();
}

async function classifyRunIds(
  prisma: MessageDb,
  rows: readonly { runId: string | null }[],
): Promise<{ backgroundRunIds: Set<string>; peerRunIds: Set<string> }> {
  const runIds = [...new Set(rows.flatMap((row) => (row.runId ? [row.runId] : [])))];
  if (runIds.length === 0) return { backgroundRunIds: new Set(), peerRunIds: new Set() };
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
  return { backgroundRunIds, peerRunIds };
}

export async function withoutPeerRunMessages<
  T extends {
    id: string;
    runId: string | null;
    blocks: Prisma.JsonValue;
  },
>(prisma: MessageDb, rows: T[]): Promise<T[]> {
  const { backgroundRunIds, peerRunIds } = await classifyRunIds(prisma, rows);
  if (backgroundRunIds.size === 0 && peerRunIds.size === 0) return rows;
  return filterVisibleRunRows(rows, backgroundRunIds, peerRunIds);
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
  replyToMessageId: string | null;
  replyQuote: string | null;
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
  const replyQuotes = storedReplyQuotes(row);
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
    ...(replyQuotes.length ? { replyQuotes } : {}),
    replyPreview,
    runId: row.runId ?? undefined,
    callId: callIdFromClientNonce(row.clientNonce),
    createdAt: row.createdAt.toISOString(),
  };
}
