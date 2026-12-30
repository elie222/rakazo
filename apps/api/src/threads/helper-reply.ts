import type { Actor, MessageAuthor, ReplyPreview } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  ClientError,
  MODEL_REQUIRED_SEND_ERROR,
  WORKING_RUN_STATUSES,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  lockRows,
  touchGroupUpdatedAt,
} from "@rakazo/db";
import { buildUserMessageBlocks } from "../content/artifacts.js";
import type { sendThreadMessage } from "./thread-dispatch.js";
import { directChatAdmission } from "./thread-external-chat.js";
import type { ThreadTarget } from "./thread-target.js";
import { lockAndLoadGroupMembers } from "./thread-target.js";

export async function sendHelperReply(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: ThreadTarget,
  input: Parameters<typeof sendThreadMessage>[3],
  {
    author,
    replyToMessageId,
    repliedBotId,
    replyQuote,
    replyPreview,
    withRoutines,
  }: {
    author?: MessageAuthor;
    replyToMessageId?: string;
    repliedBotId?: string;
    replyQuote?: string;
    replyPreview?: ReplyPreview | null;
    withRoutines: boolean;
  },
) {
  if (
    !input.text?.trim() ||
    input.artifactIds?.length ||
    input.mentions?.length ||
    withRoutines ||
    input.pointSources?.length ||
    input.replyQuotes ||
    input.replyQuote ||
    input.fromPage ||
    input.meetingTranscript
  ) {
    throw new ClientError("BAD_REQUEST", "Send text only when replying to a running helper.");
  }
  if (input.noModel) throw new ClientError("BAD_REQUEST", MODEL_REQUIRED_SEND_ERROR);
  const bots =
    target.kind === "group"
      ? (await lockAndLoadGroupMembers(tx, actor, target)).map((member) => member.botId)
      : [target.botId];
  const unavailable = new ClientError(
    "CONFLICT",
    "This helper is no longer working. Check the chat for updates.",
  );
  if (!replyToMessageId || !repliedBotId || !bots.includes(repliedBotId)) throw unavailable;
  const where = {
    spaceId: actor.spaceId,
    botId: repliedBotId,
    trigger: BACKGROUND_HELPER_TRIGGER,
    sourceMessageId: replyToMessageId,
    sourceMessage: { threadId: target.threadId },
    status: { in: [...WORKING_RUN_STATUSES] },
    botOutcomeReturnedAt: null,
  };
  const found = await tx.run.findFirst({ where, select: { id: true, threadId: true } });
  if (!found) throw unavailable;
  // Recheck after any concurrent finalization.
  await lockRows(tx, { threads: [target.threadId, found.threadId] });
  if (target.kind === "bot") await directChatAdmission(actor, input, withRoutines)(tx, target);
  const helper = await tx.run.findFirst({
    where: { ...where, id: found.id },
    select: {
      id: true,
      taskId: true,
      status: true,
      trigger: true,
      userId: true,
      delegatedFromRunId: true,
    },
  });
  if (!helper) throw unavailable;
  if (helper.userId !== actor.userId)
    throw new ClientError("FORBIDDEN", "Only the person who started this helper can reply.");
  // A linked messaging run can forward its result outside the app.
  if (
    !helper.delegatedFromRunId ||
    !(await tx.run.findFirst({
      where: {
        id: helper.delegatedFromRunId,
        threadId: target.threadId,
        botId: repliedBotId,
        userId: actor.userId,
        trigger: { in: ["user", "follow_up", "reaction"] },
      },
      select: { id: true },
    }))
  )
    throw new ClientError("CONFLICT", "You can only reply to helpers started in this chat.");
  const blocks = buildUserMessageBlocks(input.text, []);
  const message = await createThreadMessageInTransaction(tx, {
    threadId: target.threadId,
    role: "user",
    authorUserId: actor.userId,
    blocks,
    replyToMessageId,
    replyQuote,
    clientNonce: input.clientNonce,
  });
  await tx.steeringMessage.create({
    data: {
      messageId: message.id,
      botId: repliedBotId,
      userId: actor.userId,
      runId: helper.id,
    },
  });
  if (target.kind === "group") await touchGroupUpdatedAt(tx, target.groupId);
  const event = await appendEventInTransaction(tx, {
    spaceId: actor.spaceId,
    threadId: target.threadId,
    botId: repliedBotId,
    type: "thread.message.created",
    payload: {
      messageId: message.id,
      seq: message.seq,
      role: "user",
      blocks,
      author,
      runIds: [helper.id],
      replyToMessageId,
      replyQuote,
      replyPreview,
    },
  });
  return { message, runs: [helper], routineRuns: [], eventSeq: event.seq };
}
