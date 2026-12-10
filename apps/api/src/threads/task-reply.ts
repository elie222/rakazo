import type { Actor, MessageBlock } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  ClientError,
  taskReplyCopyNonce,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  answerWaitingRunWithTextInTransaction,
  createThreadMessageInTransaction,
  findTextAnswerableAsk,
} from "@rakazo/db";

type HelperBlock = Extract<MessageBlock, { kind: "subagent" }>;

/** The helper card a task reply answers, and the one bot that reads it. */
export interface TaskCard {
  id: string;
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
  reply: { id: string; role: string; botId: string | null } | null,
  blocks: readonly MessageBlock[] | undefined,
): TaskCard {
  const helper = blocks?.find((block): block is HelperBlock => block.kind === "subagent");
  if (reply?.role !== "bot" || !reply.botId || !helper)
    throw new ClientError("CONFLICT", TASK_GONE_ERROR);
  return { id: reply.id, botId: reply.botId, helper };
}

/** A group's task reply goes to its card's bot alone, and only while that bot is still a member. */
export function taskReplyBots(card: TaskCard, memberBotIds: readonly string[]) {
  if (!memberBotIds.includes(card.botId)) throw new ClientError("CONFLICT", TASK_BOT_GONE_ERROR);
  return [card.botId];
}

/** The helper a task reply reaches: its card's run, while it still works for the sender. */
type TaskHelperRun = NonNullable<Awaited<ReturnType<typeof taskHelperRun>>>;

/**
 * The background helper still working on a task's card for the sender, or null when none is,
 * so the reply goes to the card's bot as a message in the chat. Read under the helper thread's
 * lock, which finishing the helper holds: a helper that ends meanwhile is seen as ended, and
 * never takes a reply it would not read.
 */
export async function taskHelperRun(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: { threadId: string; card: TaskCard },
) {
  const runId = input.card.helper.runId;
  // Cards saved before runId was recorded still link to their helper via sourceMessageId.
  const where = {
    ...(runId ? { id: runId } : { sourceMessageId: input.card.id }),
    spaceId: actor.spaceId,
    botId: input.card.botId,
    trigger: BACKGROUND_HELPER_TRIGGER,
    sourceMessage: { threadId: input.threadId },
    status: { in: [...ACTIVE_RUN_STATUSES] },
  };
  const found = await tx.run.findFirst({
    where,
    orderBy: { createdAt: "desc" },
    select: { id: true, threadId: true },
  });
  if (!found) return null;
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${found.threadId} FOR UPDATE`;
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
  // A helper acts with its starter's accounts, so only that person's words reach it.
  return run && run.userId === actor.userId ? run : null;
}

/**
 * Hands a task reply to its background helper. A reply to the helper's open question answers it
 * and resumes the helper; anything else joins the helper's own thread as a message it reads at
 * its next step, or when its question is answered.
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
    clientNonce: taskReplyCopyNonce(input.message.id),
    markUnread: false,
  });
  await tx.steeringMessage.create({
    data: { messageId: copy.id, botId: run.botId, userId: actor.userId, runId: run.id },
  });
  return run;
}
