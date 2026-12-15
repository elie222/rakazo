import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import type { Prisma, PrismaClient } from "../database/client.js";
import { THREAD_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import { notifyRealtime } from "./event-stream.js";
import type { appendEventInTransaction } from "./events.js";
import { changeMessageBlocks, storedMessageBlocks } from "./message-blocks.js";

/** The delivery key prefix of a bot's "waiting on the user" notice (see bot-messages.ts). */
const WAIT_NOTICE_NONCE_PREFIX = "bot-message:waiting:";

type NotifyThreadSeq = (threadId: string, seq: number) => Promise<void>;

interface CancelledPeerApprovalNotice {
  fromBotId: string;
  userId: string;
  attemptIds: string[];
}

interface NoticeOutcome {
  spaceId: string;
  cardMessageId?: string;
  answer?: string;
  expired: boolean;
}

/**
 * Marks the notices of an answered approval card as answered too, in the chats of the bots that
 * asked for the work, so their buttons close whichever chat the person answered in.
 */
export async function settleApprovalNotices(
  prisma: PrismaClient,
  realtime: RealtimeFanout | undefined,
  appendEvent: typeof appendEventInTransaction,
  input: { spaceId: string; runId: string; messageId: string; expired?: boolean },
  answer: string,
): Promise<void> {
  await bestEffort(
    "settle peer approval notices",
    settlePeerApprovalNotices(prisma, realtime, appendEvent, {
      spaceId: input.spaceId,
      runId: input.runId,
      cardMessageId: input.messageId,
      answer,
      expired: Boolean(input.expired),
    }),
  );
}

/**
 * Reconciles a requester-chat notice only when the caller owns the run and the underlying approval
 * is genuinely no longer pending. Rejected answers from non-owners or invalid actions leave a live
 * notice untouched; already-answered cards copy their recorded decision rather than marking expired.
 */
export async function closeStaleNotices(
  prisma: PrismaClient,
  realtime: RealtimeFanout | undefined,
  appendEvent: typeof appendEventInTransaction,
  input: { spaceId: string; runId: string; messageId: string; answeredByUserId: string },
): Promise<false> {
  await bestEffort(
    "close stale peer approval notices",
    reconcileStaleNotices(prisma, realtime, appendEvent, input),
  );
  return false;
}

/**
 * Snapshots requester-chat coordinates for peer-delegated runs before cancellation or thread clear
 * deletes their source messages. Call settleCancelledApprovalNotices after commit.
 */
export async function capturePeerApprovalNotices(
  tx: Prisma.TransactionClient,
  runs: readonly {
    id: string;
    userId: string;
    trigger?: string | null;
    sourceMessageId?: string | null;
  }[],
): Promise<CancelledPeerApprovalNotice[]> {
  const peerRuns = runs.filter(
    (run): run is typeof run & { sourceMessageId: string } =>
      run.trigger === "bot_message" && Boolean(run.sourceMessageId),
  );
  if (peerRuns.length === 0) return [];
  const [sources, attempts] = await Promise.all([
    tx.message.findMany({
      where: { id: { in: [...new Set(peerRuns.map((run) => run.sourceMessageId))] } },
      select: { id: true, blocks: true },
    }),
    tx.attempt.findMany({
      where: { runId: { in: peerRuns.map((run) => run.id) } },
      select: { id: true, runId: true },
    }),
  ]);
  const sourceById = new Map(sources.map((message) => [message.id, message]));
  const attemptsByRun = new Map<string, string[]>();
  for (const attempt of attempts) {
    const list = attemptsByRun.get(attempt.runId);
    if (list) list.push(attempt.id);
    else attemptsByRun.set(attempt.runId, [attempt.id]);
  }
  const targets: CancelledPeerApprovalNotice[] = [];
  for (const run of peerRuns) {
    const attemptIds = attemptsByRun.get(run.id);
    if (!attemptIds?.length) continue;
    const source = sourceById.get(run.sourceMessageId);
    const request = source
      ? storedMessageBlocks(source).find((block) => block.kind === "bot_message_received")
      : undefined;
    if (request?.kind !== "bot_message_received") continue;
    targets.push({ fromBotId: request.fromBotId, userId: run.userId, attemptIds });
  }
  return targets;
}

/** Closes pending mirrored notices after their helper run was stopped or its chat was cleared. */
export async function settleCancelledApprovalNotices(
  prisma: PrismaClient,
  notify: NotifyThreadSeq,
  appendEvent: typeof appendEventInTransaction,
  spaceId: string,
  targets: readonly CancelledPeerApprovalNotice[],
): Promise<void> {
  if (targets.length === 0) return;
  await bestEffort(
    "settle cancelled peer approval notices",
    Promise.all(
      targets.map((target) =>
        settleNoticesInRequesterChat(
          prisma,
          notify,
          appendEvent,
          target.fromBotId,
          target.userId,
          target.attemptIds,
          { spaceId, expired: false },
        ),
      ),
    ),
  );
}

async function reconcileStaleNotices(
  prisma: PrismaClient,
  realtime: RealtimeFanout | undefined,
  appendEvent: typeof appendEventInTransaction,
  input: { spaceId: string; runId: string; messageId: string; answeredByUserId: string },
): Promise<void> {
  const run = await prisma.run.findFirst({
    where: { id: input.runId, spaceId: input.spaceId },
    select: {
      userId: true,
      status: true,
      sourceMessageId: true,
      attempts: { select: { id: true } },
    },
  });
  if (!run || run.userId !== input.answeredByUserId) return;
  const card = await prisma.message.findFirst({
    where: { id: input.messageId, runId: input.runId, role: "bot" },
    select: { id: true, blocks: true },
  });
  const ask = card
    ? storedMessageBlocks(card).find(
        (block) => block.kind === "ask" && Boolean(block.approvalEffectId),
      )
    : undefined;
  // A still-pending card on a waiting run means the submission was rejected, not stale.
  if (run.status === "waiting_input" && !(ask?.kind === "ask" && ask.status === "answered")) {
    return;
  }
  const outcome =
    ask?.kind === "ask" && ask.status === "answered"
      ? { answer: ask.answer, expired: Boolean(ask.expired) }
      : { expired: true };
  await settleNoticesForRun(
    prisma,
    (threadId, seq) => notifyRealtime(realtime, threadId, seq),
    appendEvent,
    run,
    { spaceId: input.spaceId, cardMessageId: input.messageId, ...outcome },
  );
}

async function settlePeerApprovalNotices(
  prisma: PrismaClient,
  realtime: RealtimeFanout | undefined,
  appendEvent: typeof appendEventInTransaction,
  input: {
    spaceId: string;
    runId: string;
    cardMessageId: string;
    answer?: string;
    expired: boolean;
  },
): Promise<void> {
  const run = await prisma.run.findFirst({
    where: { id: input.runId, spaceId: input.spaceId },
    select: { userId: true, sourceMessageId: true, attempts: { select: { id: true } } },
  });
  if (!run) return;
  await settleNoticesForRun(
    prisma,
    (threadId, seq) => notifyRealtime(realtime, threadId, seq),
    appendEvent,
    run,
    input,
  );
}

async function settleNoticesForRun(
  prisma: PrismaClient,
  notify: NotifyThreadSeq,
  appendEvent: typeof appendEventInTransaction,
  run: { userId: string; sourceMessageId: string | null; attempts: { id: string }[] },
  input: NoticeOutcome,
): Promise<void> {
  // A notice sits in the asking bot's chat under a key per paused attempt, so it is found there
  // by key instead of by searching the space.
  if (!run.sourceMessageId || run.attempts.length === 0) return;
  const source = await prisma.message.findUnique({
    where: { id: run.sourceMessageId },
    select: { id: true, blocks: true },
  });
  const request = source
    ? storedMessageBlocks(source).find((block) => block.kind === "bot_message_received")
    : undefined;
  if (request?.kind !== "bot_message_received") return;
  await settleNoticesInRequesterChat(
    prisma,
    notify,
    appendEvent,
    request.fromBotId,
    run.userId,
    run.attempts.map((attempt) => attempt.id),
    input,
  );
}

async function resolveRequesterThreadId(
  prisma: PrismaClient,
  spaceId: string,
  fromBotId: string,
  userId: string,
): Promise<string | undefined> {
  const requester = await prisma.bot.findFirst({
    where: { id: fromBotId, spaceId },
    select: { conversationMode: true, thread: { select: { id: true } } },
  });
  if (!requester) return undefined;
  if (requester.conversationMode === "private") {
    const memberThread = await prisma.thread.findFirst({
      where: { spaceId, memberBotId: fromBotId, memberUserId: userId },
      select: { id: true },
    });
    return memberThread?.id;
  }
  return requester.thread?.id;
}

async function settleNoticesInRequesterChat(
  prisma: PrismaClient,
  notify: NotifyThreadSeq,
  appendEvent: typeof appendEventInTransaction,
  fromBotId: string,
  userId: string,
  attemptIds: readonly string[],
  input: NoticeOutcome,
): Promise<void> {
  const requesterThreadId = await resolveRequesterThreadId(
    prisma,
    input.spaceId,
    fromBotId,
    userId,
  );
  if (!requesterThreadId) return;
  const notices = await prisma.message.findMany({
    where: {
      threadId: requesterThreadId,
      clientNonce: { in: attemptIds.map((id) => WAIT_NOTICE_NONCE_PREFIX + id) },
    },
    select: { id: true, threadId: true, blocks: true },
  });
  const pending = notices.filter((notice) => pendingNotice(notice, input.cardMessageId));
  for (const notice of pending) {
    const seq = await prisma.$transaction(
      (tx) => settleNotice(tx, appendEvent, input, notice),
      THREAD_LOCK_TRANSACTION_OPTIONS,
    );
    if (seq !== undefined) await notify(notice.threadId, seq);
  }
}

function pendingNotice(message: { id: string; blocks: unknown }, cardMessageId?: string) {
  return storedMessageBlocks(message).some(
    (block) =>
      block.kind === "bot_message_received" &&
      block.approval?.status === "pending" &&
      (cardMessageId === undefined || block.approval.messageId === cardMessageId),
  );
}

async function settleNotice(
  tx: Prisma.TransactionClient,
  appendEvent: typeof appendEventInTransaction,
  input: NoticeOutcome,
  notice: { id: string; threadId: string },
): Promise<number | undefined> {
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${notice.threadId} FOR UPDATE`;
  const message = await tx.message.findUnique({
    where: { id: notice.id },
    select: { id: true, blocks: true, thread: { select: { botId: true, memberBotId: true } } },
  });
  const botId = message?.thread.botId ?? message?.thread.memberBotId;
  if (!message || !botId || !pendingNotice(message, input.cardMessageId)) return undefined;
  const changed = changeMessageBlocks(message, (block) =>
    block.kind === "bot_message_received" &&
    block.approval?.status === "pending" &&
    (input.cardMessageId === undefined || block.approval.messageId === input.cardMessageId)
      ? {
          ...block,
          approval: {
            ...block.approval,
            status: "answered" as const,
            ...(input.answer ? { answer: input.answer } : {}),
            ...(input.expired ? { expired: true as const } : {}),
          },
        }
      : block,
  );
  if (!changed) return undefined;
  await tx.message.update({ where: { id: message.id }, data: { blocks: changed.stored } });
  const event = await appendEvent(tx, {
    spaceId: input.spaceId,
    threadId: notice.threadId,
    botId,
    type: "thread.message.updated",
    payload: { messageId: message.id, role: "user", blocks: changed.blocks },
  });
  return event.seq;
}
