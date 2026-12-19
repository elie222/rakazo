import type {
  MessageAuthor,
  MessageBlock,
  ThreadMessage,
  ThreadMessagePage,
} from "@rakazo/contracts";
import { MessageBlock as MessageBlockSchema, peerReceiptMarksUnread } from "@rakazo/contracts";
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
  messageReaction,
  peerReceiptHasFiles,
  startsPeerWork,
  visibleTranscriptBlock,
} from "@rakazo/core";
import { isPageCardMessage, messageReplyPreview } from "@rakazo/core/message-quote";
import type { PrismaClient } from "@rakazo/db";
import {
  currentDbContext,
  loadMessageAuthors,
  Prisma,
  storedMessageBlocks,
  storedReplyQuotes,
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

type ReactionParentContext = {
  isReaction: boolean;
  seq: number;
};

function unreadCandidate(
  row: UnreadSummaryRow,
  blocks: readonly MessageBlock[],
  authors?: ReadonlyMap<string, MessageAuthor | undefined>,
  reactionVisible = false,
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
    reactionVisible,
  };
}

function reactionIsVisible(
  row: Pick<UnreadSummaryRow, "id" | "role" | "replyToMessageId" | "seq">,
  blocks: readonly MessageBlock[],
  linkedAnswerIds: ReadonlySet<string>,
  reactionParents: ReadonlyMap<string, ReactionParentContext>,
): boolean {
  if (!messageReaction({ ...row, blocks: [...blocks] })) return false;
  if (linkedAnswerIds.has(row.id)) return true;
  const parentId = row.replyToMessageId;
  if (!parentId) return false;
  const parent = reactionParents.get(parentId);
  // A parent outside the loaded history stays a standalone reply. When the parent is known,
  // match projectMessageReactions only when the around page will actually load that parent.
  if (!parent || Math.abs(parent.seq - row.seq) > 50) return true;
  return parent.isReaction && !linkedAnswerIds.has(parentId);
}

function isFoldablePeerReply(
  row: Pick<UnreadSummaryRow, "role" | "runId">,
  blocks: readonly MessageBlock[],
  peerRunIds: ReadonlySet<string>,
): boolean {
  if (!row.runId || row.role !== "bot" || !peerRunIds.has(row.runId)) return false;
  if (isPeerReceiptBlocks(blocks)) return false;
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
  userId: string,
  boundaryProseBotId?: string | null,
  signal?: AbortSignal,
): Promise<"found" | "exhausted" | "truncated"> {
  let cursor = maxSeq;
  let canFoldBoundaryBot = boundaryProseBotId !== undefined;
  for (let batch = 0; batch < UNREAD_SUMMARY_MAX_BATCHES; batch += 1) {
    if (signal?.aborted) return "truncated";
    const rows = await prisma.message.findMany({
      where: { threadId, seq: { lte: cursor } },
      orderBy: { seq: "desc" },
      take: UNREAD_SUMMARY_BATCH_SIZE,
      select: unreadSummarySelect,
    });
    if (signal?.aborted) return "truncated";
    if (rows.length === 0) return "exhausted";
    const readableRows = rows.filter((row) => canReadThreadBlocks(row.blocks, userId));
    const visibleRows =
      readableRows.length > 0 ? await withoutPeerRunMessages(prisma, readableRows) : [];
    if (signal?.aborted) return "truncated";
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

async function loadPeerRunMarkers(
  prisma: MessageDb,
  threadId: string,
  unresolvedPeerRuns: ReadonlySet<string>,
  maxSeq: number,
  userId: string,
  checkedPeerMarkerRuns: Set<string>,
  foldedPeerRunIds: Set<string>,
  budget: { batches: number },
  signal?: AbortSignal,
): Promise<boolean> {
  const remainingRuns = new Set(unresolvedPeerRuns);
  let markerCursor: number | undefined;
  while (remainingRuns.size > 0) {
    if (signal?.aborted || budget.batches >= UNREAD_SUMMARY_MAX_BATCHES) return false;
    budget.batches += 1;
    const markers = await prisma.message.findMany({
      where: {
        threadId,
        role: "user",
        runId: { in: [...remainingRuns] },
        seq: markerCursor === undefined ? { lte: maxSeq } : { gt: markerCursor, lte: maxSeq },
        blocks: { array_contains: [{ kind: "bot_message_received" }] },
      },
      orderBy: { seq: "asc" },
      take: UNREAD_SUMMARY_BATCH_SIZE,
      select: { id: true, seq: true, runId: true, replyToMessageId: true, blocks: true },
    });
    if (signal?.aborted) return false;
    for (const marker of markers) {
      if (!marker.runId || checkedPeerMarkerRuns.has(marker.runId)) continue;
      if (!canReadThreadBlocks(marker.blocks, userId)) continue;
      const blocks = storedMessageBlocks({ id: marker.id, blocks: marker.blocks });
      if (!blocks.some((block) => block.kind === "bot_message_received")) continue;
      checkedPeerMarkerRuns.add(marker.runId);
      remainingRuns.delete(marker.runId);
      if (startsPeerWork({ replyToMessageId: marker.replyToMessageId, blocks })) {
        foldedPeerRunIds.add(marker.runId);
      }
    }
    if (markers.length < UNREAD_SUMMARY_BATCH_SIZE) break;
    markerCursor = markers[markers.length - 1]!.seq;
  }
  for (const runId of remainingRuns) checkedPeerMarkerRuns.add(runId);
  return true;
}

/**
 * Finds the first substantive visible unread message after `unreadAfterSeq` for `userId`.
 * Matches client transcript folding (`canReadThreadBlocks`, `foldPeerReplies`,
 * `projectBotMentions`, `unreadDividerMessageId`) and returns `undefined` when scan bounds
 * truncate or `signal` aborts before certainty so clients keep fallback semantics.
 */
export async function findFirstUnreadMessageId(
  prisma: MessageDb,
  threadId: string,
  unreadAfterSeq: number,
  userId: string,
  options?: { signal?: AbortSignal },
): Promise<string | null | undefined> {
  const signal = options?.signal;
  if (signal?.aborted) return undefined;

  let cursor = unreadAfterSeq;
  let firstUnread: { id: string; seq: number } | null = null;
  let hasEarlierVisible = false;
  let forwardTruncated = false;
  let boundaryCheckOpen = unreadAfterSeq >= 0;
  let boundaryBotId: string | null | undefined;
  let boundaryProseBotId: string | null | undefined;
  const linkedAnswerIds = new Set<string>();
  const reactionParents = new Map<string, ReactionParentContext>();
  let pendingPageCards: Array<{ id: string; seq: number; botId: string | null }> = [];

  const knownPeerRunIds = new Set<string>();
  const checkedPeerMarkerRuns = new Set<string>();
  const foldedPeerRunIds = new Set<string>();
  const peerMarkerBudget = { batches: 0 };
  const knownAuthors = new Map<string, MessageAuthor | undefined>([
    [userId, { id: userId, name: "" }],
  ]);
  let pendingMentions: Array<{ id: string; seq: number; botId: string | null }> = [];

  for (let batch = 0; batch < UNREAD_SUMMARY_MAX_BATCHES; batch += 1) {
    if (signal?.aborted) return undefined;
    const rows = await prisma.message.findMany({
      where: { threadId, seq: { gt: cursor } },
      orderBy: { seq: "asc" },
      take: UNREAD_SUMMARY_BATCH_SIZE,
      select: unreadSummarySelect,
    });
    if (signal?.aborted) return undefined;
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1]!.seq;
    for (const row of rows) {
      const blocks = storedMessageBlocks(row);
      reactionParents.set(row.id, {
        isReaction: Boolean(messageReaction({ ...row, blocks: [...blocks] })),
        seq: row.seq,
      });
      for (const block of blocks) {
        if (block.kind === "ask" && block.status === "answered" && block.answerMessageId) {
          linkedAnswerIds.add(block.answerMessageId);
        }
      }
    }

    const parentIdsToLoad = rows
      .filter((row) => messageReaction({ ...row, blocks: storedMessageBlocks(row) }))
      .map((row) => row.replyToMessageId)
      .filter((id): id is string => id !== null && !reactionParents.has(id));
    if (parentIdsToLoad.length > 0) {
      const parentRows = await prisma.message.findMany({
        where: { threadId, id: { in: [...new Set(parentIdsToLoad)] } },
        select: unreadSummarySelect,
      });
      for (const parentRow of parentRows) {
        const blocks = storedMessageBlocks(parentRow);
        reactionParents.set(parentRow.id, {
          isReaction: Boolean(messageReaction({ ...parentRow, blocks: [...blocks] })),
          seq: parentRow.seq,
        });
        for (const block of blocks) {
          if (block.kind === "ask" && block.status === "answered" && block.answerMessageId) {
            linkedAnswerIds.add(block.answerMessageId);
          }
        }
      }
    }

    const readableRows = rows.filter((row) => canReadThreadBlocks(row.blocks, userId));
    if (readableRows.length > 0) {
      const { backgroundRunIds, peerRunIds } = await classifyRunIds(prisma, readableRows);
      if (signal?.aborted) return undefined;
      for (const runId of peerRunIds) knownPeerRunIds.add(runId);

      const visibleRows = filterVisibleRunRows(readableRows, backgroundRunIds, peerRunIds);
      const decoded = visibleRows.map((row) => ({ row, blocks: storedMessageBlocks(row) }));
      const unresolvedPeerRuns = new Set<string>();
      const missingAuthors = new Set<string>();

      for (const { row, blocks } of decoded) {
        if (row.runId && blocks.some((block) => block.kind === "bot_message_received")) {
          if (!checkedPeerMarkerRuns.has(row.runId)) {
            checkedPeerMarkerRuns.add(row.runId);
            unresolvedPeerRuns.delete(row.runId);
            if (startsPeerWork({ replyToMessageId: row.replyToMessageId, blocks })) {
              foldedPeerRunIds.add(row.runId);
            }
          }
        } else if (
          row.runId &&
          !checkedPeerMarkerRuns.has(row.runId) &&
          isFoldablePeerReply(row, blocks, knownPeerRunIds)
        ) {
          unresolvedPeerRuns.add(row.runId);
        }
        if (row.role === "user" && row.authorUserId && !knownAuthors.has(row.authorUserId)) {
          missingAuthors.add(row.authorUserId);
        }
      }

      if (unresolvedPeerRuns.size > 0) {
        const resolved = await loadPeerRunMarkers(
          prisma,
          threadId,
          unresolvedPeerRuns,
          cursor,
          userId,
          checkedPeerMarkerRuns,
          foldedPeerRunIds,
          peerMarkerBudget,
          signal,
        );
        if (!resolved) return undefined;
      }

      if (missingAuthors.size > 0) {
        if (signal?.aborted) return undefined;
        const authorIds = [...missingAuthors];
        const loaded = await loadMessageAuthors(prisma, authorIds);
        if (signal?.aborted) return undefined;
        for (const id of authorIds) knownAuthors.set(id, loaded.get(id));
      }

      for (const { row, blocks } of decoded) {
        if (isPageCardMessage(blocks) && row.role === "bot") {
          if (
            pendingPageCards.length > 0 &&
            row.botId !== pendingPageCards[0]!.botId &&
            firstUnread === null
          ) {
            firstUnread = pendingPageCards[0]!;
            pendingPageCards = [];
          }
          pendingPageCards.push({ id: row.id, seq: row.seq, botId: row.botId });
          continue;
        }
        if (pendingPageCards.length > 0) {
          const sameBot = row.role === "bot" && row.botId === pendingPageCards[0]!.botId;
          if (sameBot && blocks.some(isBotProseBlock)) {
            pendingPageCards = [];
          } else if (!sameBot && firstUnread === null) {
            firstUnread = pendingPageCards[0]!;
            pendingPageCards = [];
          }
        }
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
            if (!boundaryCheckOpen) break;
          } else if (blocks.some(isBotProseBlock)) {
            pendingMentions = [];
            if (firstUnread !== null && !boundaryCheckOpen) break;
          }
        }

        if (firstUnread !== null) {
          if (!boundaryCheckOpen && pendingMentions.length === 0) break;
          continue;
        }
        if (isChildBotAnnouncement({ role: row.role, blocks })) {
          pendingMentions.push({ id: row.id, seq: row.seq, botId: row.botId });
          continue;
        }

        const candidate = unreadCandidate(
          row,
          blocks,
          knownAuthors,
          reactionIsVisible(row, blocks, linkedAnswerIds, reactionParents),
        );
        if (isUnreadSubstantiveMessage(candidate, userId)) {
          firstUnread = { id: row.id, seq: row.seq };
          if (pendingMentions.length === 0 && !boundaryCheckOpen) break;
        } else if (
          pendingMentions.length === 0 &&
          isVisibleTranscriptMessage(candidate, false, candidate.reactionVisible ?? false)
        ) {
          hasEarlierVisible = true;
          boundaryCheckOpen = false;
        }
      }
    }

    if (
      (firstUnread !== null && pendingMentions.length === 0 && !boundaryCheckOpen) ||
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
  if (!forwardTruncated && firstUnread === null && pendingPageCards.length > 0) {
    firstUnread = pendingPageCards[0]!;
    pendingPageCards = [];
  }
  if (pendingPageCards.length > 0) hasEarlierVisible = true;
  if (forwardTruncated && (firstUnread === null || pendingMentions.length > 0)) {
    return undefined;
  }
  if (firstUnread === null) return null;
  if (!hasEarlierVisible) {
    if (unreadAfterSeq < 0) return null;
    if (forwardTruncated && boundaryCheckOpen) return undefined;
    const earlier = await hasVisibleMessageAtOrBefore(
      prisma,
      threadId,
      unreadAfterSeq,
      userId,
      boundaryProseBotId,
      signal,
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
  return resolvedRows.map((row) => toThreadMessage(row, authors));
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
    blocks: storedMessageBlocks(row).map(visibleTranscriptBlock),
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
