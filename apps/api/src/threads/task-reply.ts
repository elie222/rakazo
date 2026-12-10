import { ORPCError } from "@orpc/server";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  answerWaitingRunWithTextInTransaction,
  createThreadMessageInTransaction,
  findTextAnswerableAsk,
} from "@rakazo/db";

type HelperBlock = Extract<MessageBlock, { kind: "subagent" }>;

/** The helper card a task reply answers, and the one bot that reads it. */
export interface TaskCard {
  botId: string;
  helper: HelperBlock;
}

const TASK_GONE_ERROR = "This task is no longer in the chat.";
const TASK_BOT_GONE_ERROR = "This task's bot is no longer in the chat.";

/**
 * A task reply is refused, not sent somewhere else, when its card is gone (the chat was cleared)
 * or is not a helper's card: as a plain message it would reach bots the person did not pick.
 */
export function taskReplyCard(
  reply: { role: string; botId: string | null } | null,
  blocks: readonly MessageBlock[] | undefined,
): TaskCard {
  const helper = blocks?.find((block): block is HelperBlock => block.kind === "subagent");
  if (reply?.role !== "bot" || !reply.botId || !helper)
    throw new ORPCError("CONFLICT", { message: TASK_GONE_ERROR });
  return { botId: reply.botId, helper };
}

/** A group's task reply goes to its card's bot alone, and only while that bot is still a member. */
export function taskReplyBots(card: TaskCard, memberBotIds: readonly string[]) {
  if (!memberBotIds.includes(card.botId))
    throw new ORPCError("CONFLICT", { message: TASK_BOT_GONE_ERROR });
  return [card.botId];
}

/**
 * Hands a task reply to the background helper still working on it. A reply to the helper's
 * open question answers it and resumes the helper; anything else joins the helper's own thread
 * as a message it reads at its next step, or when its question is answered. Null when no helper
 * of the sender's is still at work, so the reply goes to the card's bot as a message in the chat.
 */
export async function resumeHelperWithReply(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: {
    threadId: string;
    card: TaskCard;
    message: { id: string; seq: number };
    text: string | undefined;
    blocks: MessageBlock[];
    attachments: readonly MessageBlock[];
  },
) {
  const runId = input.card.helper.runId;
  if (!runId) return null;
  const run = await tx.run.findFirst({
    where: {
      id: runId,
      spaceId: actor.spaceId,
      botId: input.card.botId,
      trigger: BACKGROUND_HELPER_TRIGGER,
      sourceMessage: { threadId: input.threadId },
      status: { in: [...ACTIVE_RUN_STATUSES] },
    },
    select: { id: true, taskId: true, botId: true, status: true, userId: true, threadId: true },
  });
  // A helper acts with its starter's accounts, so only that person's words reach it.
  if (!run || run.userId !== actor.userId) return null;
  let resumed = false;
  if (run.status === "waiting_input" && input.text?.trim()) {
    const ask = await findTextAnswerableAsk(tx, { threadId: input.threadId, runId: run.id });
    const answered =
      ask &&
      (await answerWaitingRunWithTextInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: input.threadId,
        runId: run.id,
        answeredByUserId: actor.userId,
        answer: input.text,
        beforeMessageSeq: input.message.seq,
        answerMessageId: input.message.id,
        messageId: ask.messageId,
      }));
    if (answered) {
      resumed = true;
      run.status = "queued";
      // A helper reads only its own thread, so files that came with the answer follow it there.
      if (!input.attachments.length) return run;
    }
  }
  const copy = await createThreadMessageInTransaction(tx, {
    threadId: run.threadId,
    role: "user",
    authorUserId: actor.userId,
    botId: run.botId,
    blocks: resumed ? [...input.attachments] : input.blocks,
    markUnread: false,
  });
  await tx.steeringMessage.create({
    data: { messageId: copy.id, botId: run.botId, userId: actor.userId, runId: run.id },
  });
  return run;
}
