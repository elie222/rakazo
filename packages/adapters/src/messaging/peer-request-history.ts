import { MessageBlock } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, botMessageContext, isQuietPeerRequest } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { readMessageBlocks } from "@rakazo/db";

/** How many rows to inspect per history read while holding the delivery lock. */
const OPEN_REQUEST_LOOKBACK = 100;
type OpenRequest = { id: string } | "none" | "unrelated" | "unknown";

/** Called with both threads locked. Repeats have no run of their own, so check
 * a short consecutive suffix. If the original wake is out of view, wake again. */
export async function hasQueuedStatus(
  tx: Prisma.TransactionClient,
  threadId: string,
  peerBotId: string,
  userId: string,
  requestId: string,
  text: string,
): Promise<boolean> {
  const recent = await tx.message.findMany({
    where: { threadId },
    orderBy: { seq: "desc" },
    take: 8,
    select: { id: true, runId: true, replyToMessageId: true, blocks: true },
  });
  for (const message of recent) {
    if (message.replyToMessageId !== requestId) return false;
    const { blocks, intact } = readMessageBlocks(message);
    if (!intact || blocks.length !== 1) return false;
    const block = MessageBlock.safeParse(blocks[0]).data;
    if (
      block?.kind !== "bot_message_received" ||
      block.intent !== "status" ||
      block.fromBotId !== peerBotId ||
      block.text !== text ||
      block.hasSharedFiles ||
      block.markUnread
    )
      return false;
    if (message.runId) {
      const pending = await tx.run.findFirst({
        where: {
          id: message.runId,
          threadId,
          userId,
          sourceMessageId: message.id,
          trigger: "bot_message",
          status: "queued",
          startedAt: null,
        },
        select: { id: true },
      });
      return pending !== null;
    }
  }
  return false;
}

/**
 * Find the latest outstanding request to the peer. Explicit result links settle their own
 * requests; each older unlinked result settles at most one preceding request.
 */
export async function findOpenRequestTo(
  prisma: Pick<PrismaClient, "message" | "run">,
  threadId: string,
  peerBotId: string,
  {
    beforeSeq,
    requestId,
    repeatableUpdate,
  }: {
    beforeSeq?: number;
    requestId?: string;
    repeatableUpdate?: { intent: "fyi" | "status"; text: string };
  } = {},
): Promise<OpenRequest> {
  const recent = await prisma.message.findMany({
    where: {
      threadId,
      seq: beforeSeq === undefined ? undefined : { lt: beforeSeq },
      OR: [
        { blocks: { array_contains: [{ kind: "bot_message_sent" }] } },
        { blocks: { array_contains: [{ kind: "bot_message_received" }] } },
      ],
    },
    orderBy: { seq: "desc" },
    take: OPEN_REQUEST_LOOKBACK + 1,
    select: { id: true, seq: true, blocks: true, replyToMessageId: true },
  });
  const answered = new Set<string>();
  let unlinkedResults = 0;
  const priorUpdateIds = new Set<string>();
  const oldestUnexamined = recent[OPEN_REQUEST_LOOKBACK];
  const isRequestToPeer = (block: MessageBlock) =>
    block.kind === "bot_message_sent" &&
    block.toBotId === peerBotId &&
    isQuietPeerRequest(block.intent);
  const recordPeerReceipts = (
    message: { id: string; replyToMessageId: string | null },
    blocks: readonly MessageBlock[],
  ) => {
    for (const block of blocks) {
      if (block.kind === "bot_message_received" && block.fromBotId === peerBotId) {
        if (
          repeatableUpdate !== undefined &&
          block.intent === repeatableUpdate.intent &&
          block.text === repeatableUpdate.text &&
          requestId !== undefined &&
          message.replyToMessageId === requestId
        ) {
          priorUpdateIds.add(message.id);
        }
        if (block.intent === "result") {
          if (message.replyToMessageId) answered.add(message.replyToMessageId);
          else unlinkedResults += 1;
        }
      }
    }
  };
  let openRequestId: string | undefined;
  for (const message of recent.slice(0, OPEN_REQUEST_LOOKBACK)) {
    const { blocks, intact } = readMessageBlocks(message);
    if (!intact) return "unknown";
    recordPeerReceipts(message, blocks);
    if (blocks.some(isRequestToPeer)) {
      const explicitlyAnswered = answered.has(message.id);
      const open = !explicitlyAnswered && unlinkedResults === 0;
      if (message.id === requestId || (requestId === undefined && open)) {
        if (!open) return "none";
        openRequestId = message.id;
        break;
      }
      if (!explicitlyAnswered && unlinkedResults > 0) unlinkedResults -= 1;
    }
    if (message.id === requestId) return "unrelated";
  }

  if (openRequestId === undefined) {
    if (!oldestUnexamined) return requestId === undefined ? "none" : "unrelated";
    if (requestId === undefined) return "unknown";
    if (answered.has(requestId)) return "none";
    // A request linked by this exchange stays reachable after newer receipts fill the scan.
    const request = await prisma.message.findUnique({
      where: { id: requestId, threadId },
      select: {
        id: true,
        seq: true,
        blocks: true,
        replies: {
          where: { threadId, blocks: { array_contains: [{ kind: "bot_message_received" }] } },
          orderBy: { seq: "desc" },
          take: OPEN_REQUEST_LOOKBACK + 1,
          select: { id: true, blocks: true, replyToMessageId: true },
        },
      },
    });
    if (!request) return "unrelated";
    const { blocks, intact } = readMessageBlocks(request);
    if (!intact) return "unknown";
    if (!blocks.some(isRequestToPeer)) return "unrelated";
    for (const reply of request.replies.slice(0, OPEN_REQUEST_LOOKBACK)) {
      const receipt = readMessageBlocks(reply);
      if (!receipt.intact) return "unknown";
      recordPeerReceipts(reply, receipt.blocks);
    }
    if (answered.has(requestId)) return "none";
    if (unlinkedResults > 0 || request.replies.length > OPEN_REQUEST_LOOKBACK) return "unknown";
    if (request.seq < oldestUnexamined.seq) {
      // Read the sequence range directly so the index and limit bound the work before filtering.
      const gap = await prisma.message.findMany({
        where: {
          threadId,
          seq: { gt: request.seq, lte: oldestUnexamined.seq },
        },
        orderBy: { seq: "desc" },
        take: OPEN_REQUEST_LOOKBACK + 1,
        select: { id: true, blocks: true, replyToMessageId: true },
      });
      if (gap.length > OPEN_REQUEST_LOOKBACK) return "unknown";
      for (const row of gap) {
        if (row.replyToMessageId !== null) continue;
        const receipt = readMessageBlocks(row);
        if (!receipt.intact) return "unknown";
        recordPeerReceipts(row, receipt.blocks);
        if (unlinkedResults > 0) return "unknown";
      }
    }
    openRequestId = request.id;
  }

  const priorRelay =
    priorUpdateIds.size > 0
      ? await prisma.run.findFirst({
          where: {
            threadId,
            sourceMessageId: { in: [...priorUpdateIds] },
            trigger: "bot_message",
            status: { in: [...ACTIVE_RUN_STATUSES, "completed"] },
          },
          select: { id: true },
        })
      : null;
  return priorRelay ? "none" : { id: openRequestId };
}

// A first FYI is not an answer. For a later reply, its originating run can still identify
// the exact request that started the exchange.
export async function requestBehindInitialFyi(
  prisma: Pick<PrismaClient, "message" | "run">,
  source: { id: string; blocks: Prisma.JsonValue },
  delegate: { botId: string; threadId: string },
  requesterId: string,
): Promise<string | undefined> {
  const { blocks, intact } = readMessageBlocks(source);
  const receipt = botMessageContext(blocks);
  if (!intact || receipt?.intent !== "fyi" || receipt.fromBotId !== delegate.botId) return;
  if (!receipt.returnToMessageId) return;
  const sent = await prisma.message.findUnique({
    where: {
      id: receipt.returnToMessageId,
      threadId: delegate.threadId,
      botId: delegate.botId,
      role: "bot",
    },
    select: { runId: true },
  });
  if (!sent?.runId) return;
  const origin = await prisma.run.findFirst({
    where: {
      id: sent.runId,
      threadId: delegate.threadId,
      botId: delegate.botId,
      trigger: "bot_message",
      sourceMessage: { threadId: delegate.threadId, role: "user" },
    },
    select: { sourceMessage: { select: { id: true, blocks: true } } },
  });
  if (!origin?.sourceMessage) return;
  const requestBlocks = readMessageBlocks(origin.sourceMessage);
  const request = botMessageContext(requestBlocks.blocks);
  if (
    requestBlocks.intact &&
    request?.fromBotId === requesterId &&
    isQuietPeerRequest(request.intent)
  ) {
    return request.returnToMessageId;
  }
}
