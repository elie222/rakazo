import type { Actor, MessageBlock } from "@rakazo/contracts";
import { MessageBlock as MessageBlockSchema } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  blocksToAgentHistoryText,
  ClientError,
  TASK_REPLY_STEERING_ORIGIN,
  taskReplyCopyNonce,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  answerWaitingRunWithTextInTransaction,
  appendEventInTransaction,
  createThreadMessageInTransaction,
  findTextAnswerableAsk,
} from "@rakazo/db";

type HelperBlock = Extract<MessageBlock, { kind: "subagent" }>;

/** The helper card a task reply answers, and the single bot that reads it. */
export interface TaskCard {
  id: string;
  botId: string;
  helper: HelperBlock;
}

const TASK_GONE_ERROR = "This task is no longer in the chat.";
const TASK_BOT_GONE_ERROR = "This task's bot is no longer in the chat.";
const TASK_OWNER_ERROR = "Only the person who started this task can reply while it works.";

/** Re-read under the parent lock in case the chat was cleared while preparing attachments. */
export async function taskReplyCard(
  tx: Prisma.TransactionClient,
  threadId: string,
  id: string | undefined,
): Promise<TaskCard> {
  if (!id) throw new ClientError("CONFLICT", TASK_GONE_ERROR);
  const card = await tx.message.findFirst({
    where: { id, threadId, role: "bot" },
    select: { blocks: true, botId: true },
  });
  const blocks = MessageBlockSchema.array().safeParse(card?.blocks);
  const helper = blocks.data?.find((block) => block.kind === "subagent");
  if (!card?.botId || !helper) throw new ClientError("CONFLICT", TASK_GONE_ERROR);
  return { id, botId: card.botId, helper };
}

/** A group's task reply goes to its card's bot alone, and only while that bot is still a member. */
export function taskReplyBots(card: TaskCard, memberBotIds: readonly string[]): string[] {
  if (!memberBotIds.includes(card.botId)) {
    throw new ClientError("CONFLICT", TASK_BOT_GONE_ERROR);
  }
  return [card.botId];
}

type TaskHelperRun = NonNullable<Awaited<ReturnType<typeof taskHelperRun>>>;

/**
 * The background helper still working on a task's card, or null when ended. Refuses a reply
 * from anyone but the person it works for.
 * Must be called while holding the parent thread lock; acquires the helper thread lock before
 * re-checking status and outcome return so finalization or expiry cannot race ahead of steering.
 */
export async function taskHelperRun(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: { threadId: string; card: TaskCard },
) {
  const runId = input.card.helper.runId;
  // Cards saved before runId was recorded still link to their helper via sourceMessageId.
  const where = {
    id: runId,
    sourceMessageId: input.card.id,
    spaceId: actor.spaceId,
    botId: input.card.botId,
    trigger: BACKGROUND_HELPER_TRIGGER,
    sourceMessage: { threadId: input.threadId },
    status: { in: [...ACTIVE_RUN_STATUSES] },
    botOutcomeReturnedAt: null,
  };
  const found = await tx.run.findFirst({
    where,
    orderBy: { createdAt: "desc" },
    select: { id: true, threadId: true },
  });
  if (!found) return null;
  if (found.threadId !== input.threadId) {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${found.threadId} FOR UPDATE`;
  }
  const run = await tx.run.findFirst({
    where: { ...where, id: found.id },
    select: {
      id: true,
      taskId: true,
      botId: true,
      status: true,
      trigger: true,
      userId: true,
      threadId: true,
      modelProvider: true,
      modelId: true,
      modelPinned: true,
      thinkingLevel: true,
    },
  });
  if (!run) return null;
  // A helper acts with its starter's accounts, so only that person's replies reach it.
  if (run.userId !== actor.userId) throw new ClientError("FORBIDDEN", TASK_OWNER_ERROR);
  return run;
}

/**
 * Hands a task reply to its active background helper. If the helper is waiting on a question,
 * text or file-only replies answer and resume it; any steering copy carries the task-reply origin
 * (preventing external linked-chat leakage) and preserves a pinned helper's model if forwarded later.
 */
export async function resumeHelperWithReply(
  tx: Prisma.TransactionClient,
  actor: Actor,
  run: TaskHelperRun,
  input: {
    threadId: string;
    message: { id: string; seq: number };
    text: string | undefined;
    blocks: MessageBlock[];
    attachments: readonly MessageBlock[];
  },
) {
  let resumed = false;
  const answerText = input.text?.trim() || blocksToAgentHistoryText([...input.attachments]).trim();
  if (run.status === "waiting_input" && answerText) {
    const ask = await findTextAnswerableAsk(tx, { threadId: input.threadId, runId: run.id });
    const answered =
      ask &&
      (await answerWaitingRunWithTextInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: input.threadId,
        runId: run.id,
        answeredByUserId: actor.userId,
        answer: answerText,
        beforeMessageSeq: input.message.seq,
        answerMessageId: input.message.id,
        messageId: ask.messageId,
      }));
    if (answered) {
      // Delivery reads this to keep a result that used the answer out of linked chats.
      await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: input.threadId,
        botId: run.botId,
        runId: run.id,
        type: "run.task_reply.answered",
        payload: { messageId: input.message.id },
      });
      resumed = true;
      run.status = "queued";
      // A helper reads only its own thread, so attachments that came with the answer follow it there.
      if (!input.attachments.length) return;
    }
  }
  const copy = await createThreadMessageInTransaction(tx, {
    threadId: run.threadId,
    role: "user",
    authorUserId: actor.userId,
    botId: run.botId,
    blocks: resumed ? [...input.attachments] : input.blocks,
    clientNonce: taskReplyCopyNonce(input.message.id),
    markUnread: false,
  });
  await tx.steeringMessage.create({
    data: {
      messageId: copy.id,
      botId: run.botId,
      userId: actor.userId,
      runId: run.id,
      originTrigger: TASK_REPLY_STEERING_ORIGIN,
      ...(run.modelPinned && run.modelProvider && run.modelId
        ? {
            modelProvider: run.modelProvider,
            modelId: run.modelId,
            thinkingLevel: run.thinkingLevel,
          }
        : {}),
    },
  });
}
