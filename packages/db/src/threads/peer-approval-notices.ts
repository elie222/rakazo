import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import type { Prisma, PrismaClient } from "../database/client.js";
import { THREAD_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import { notifyRealtime } from "./event-stream.js";
import { appendEventInTransaction } from "./events.js";
import { changeMessageBlocks, storedMessageBlocks } from "./message-blocks.js";

/** The delivery key prefix of a bot's "waiting on the user" notice (see bot-messages.ts). */
const WAIT_NOTICE_NONCE_PREFIX = "bot-message:waiting:";

/**
 * Marks the notices of an answered approval card as answered too, in the chats of the bots that
 * asked for the work, so their buttons close whichever chat the person answered in.
 */
/** Once an answer is saved, a notice left open only offers buttons that no longer apply. */
export async function settleAnsweredApprovalNotices(
  ...args: Parameters<typeof settlePeerApprovalNotices>
): Promise<void> {
  await bestEffort("settle peer approval notices", settlePeerApprovalNotices(...args));
}

export async function settlePeerApprovalNotices(
  prisma: PrismaClient,
  realtime: RealtimeFanout | undefined,
  input: { spaceId: string; cardMessageId: string; answer: string; expired: boolean },
): Promise<void> {
  const card = await prisma.message.findUnique({
    where: { id: input.cardMessageId },
    select: { createdAt: true },
  });
  if (!card) return;
  const notices = await prisma.message.findMany({
    where: {
      role: "user",
      clientNonce: { startsWith: WAIT_NOTICE_NONCE_PREFIX },
      createdAt: { gte: card.createdAt },
      thread: { spaceId: input.spaceId },
    },
    orderBy: { createdAt: "asc" },
    take: 20,
    select: { id: true, threadId: true, blocks: true },
  });
  const pending = notices.filter((notice) => pendingNotice(notice, input.cardMessageId));
  for (const notice of pending) {
    const seq = await prisma.$transaction(
      (tx) => settleNotice(tx, input, notice),
      THREAD_LOCK_TRANSACTION_OPTIONS,
    );
    if (seq !== undefined) await notifyRealtime(realtime, notice.threadId, seq);
  }
}

function pendingNotice(message: { id: string; blocks: unknown }, cardMessageId: string) {
  return storedMessageBlocks(message).some(
    (block) =>
      block.kind === "bot_message_received" &&
      block.approval?.messageId === cardMessageId &&
      block.approval.status === "pending",
  );
}

async function settleNotice(
  tx: Prisma.TransactionClient,
  input: { spaceId: string; cardMessageId: string; answer: string; expired: boolean },
  notice: { id: string; threadId: string },
): Promise<number | undefined> {
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${notice.threadId} FOR UPDATE`;
  const message = await tx.message.findUnique({
    where: { id: notice.id },
    select: { id: true, blocks: true, thread: { select: { botId: true } } },
  });
  const botId = message?.thread.botId;
  if (!message || !botId || !pendingNotice(message, input.cardMessageId)) return undefined;
  const changed = changeMessageBlocks(message, (block) =>
    block.kind === "bot_message_received" && block.approval?.messageId === input.cardMessageId
      ? {
          ...block,
          approval: {
            ...block.approval,
            status: "answered" as const,
            answer: input.answer,
            ...(input.expired ? { expired: true as const } : {}),
          },
        }
      : block,
  );
  if (!changed) return undefined;
  await tx.message.update({ where: { id: message.id }, data: { blocks: changed.stored } });
  const event = await appendEventInTransaction(tx, {
    spaceId: input.spaceId,
    threadId: notice.threadId,
    botId,
    type: "thread.message.updated",
    payload: { messageId: message.id, role: "user", blocks: changed.blocks },
  });
  return event.seq;
}
