import type { ToolQuestion } from "@rakazo/contracts";
import { toolQuestionButtons, toolQuestionChatText } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { isPrivateBot } from "@rakazo/db";
import { BUTTONS_ROW_SUFFIX } from "./chat-buttons.js";
import type { MessagingOutboundQueue } from "./messaging-outbound-queue.js";
import { resolveMessagingThreadId } from "./team-chat/team-chat-messaging.js";

/**
 * The chat-app identity a run's 1:1 messages go to: the owner's for a shared chat, the member's
 * for their private chat. Another member's run on this bot, such as a reply to their message_bot,
 * has none, so it stays in the app instead of reaching that person's chat app.
 */
export async function directChatIdentity(
  prisma: Pick<PrismaClient, "messagingIdentity">,
  run: {
    botId: string;
    userId: string;
    bot: { conversationMode: string };
    thread: { memberUserId: string | null };
  },
) {
  const member = run.thread.memberUserId;
  if (!member && isPrivateBot(run.bot)) return undefined;
  const identity = await prisma.messagingIdentity.findUnique({
    where: { botId_userId: { botId: run.botId, userId: member ?? run.userId } },
  });
  return identity?.userId === run.userId ? identity : undefined;
}

/**
 * Where a running chat-app run asks its owner a tool's question with buttons: the team-chat
 * thread its message came from, or the owner's 1:1 chat. Undefined when that chat app shows no
 * buttons or the question needs more than one click, so it is not asked there. The returned
 * function posts the question's card, whose buttons are read as it is sent.
 */
export async function toolQuestionChat(
  deps: {
    prisma: Pick<PrismaClient, "run" | "messagingIdentity">;
    delivery: Pick<MessagingOutboundQueue, "record" | "resolvePlatform">;
  },
  runId: string,
  question: ToolQuestion,
): Promise<((messageId: string) => Promise<void>) | undefined> {
  if (!toolQuestionButtons(question)) return undefined;
  const run = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: {
      botId: true,
      userId: true,
      status: true,
      trigger: true,
      bot: { select: { conversationMode: true } },
      thread: { select: { memberUserId: true } },
      externalMessage: {
        select: {
          id: true,
          status: true,
          replyThreadId: true,
          externalConversation: { select: { provider: true, conversationId: true } },
        },
      },
    },
  });
  if (run?.status !== "running" || run.trigger !== "messaging") return undefined;
  const body = toolQuestionChatText(question);
  const message = run.externalMessage;
  if (message) {
    const { provider, conversationId } = message.externalConversation;
    // Once the run answered in the thread, nothing more of it goes there.
    if (message.status !== "running") return undefined;
    if ((await deps.delivery.resolvePlatform(provider))?.capabilities.buttons !== true)
      return undefined;
    const threadId = resolveMessagingThreadId(conversationId, message.replyThreadId);
    return (messageId) =>
      deps.delivery.record({ identityId: null, threadId }, [
        {
          idempotencyKey: `external-message:${message.id}:ask:${messageId}${BUTTONS_ROW_SUFFIX}`,
          kind: "team",
          threadId,
          body,
          sourceMessageId: messageId,
        },
      ]);
  }
  const identity = await directChatIdentity(deps.prisma, run);
  if (
    !identity ||
    (await deps.delivery.resolvePlatform(identity.provider))?.capabilities.buttons !== true
  )
    return undefined;
  return (messageId) =>
    deps.delivery.record({ identityId: identity.id }, [
      {
        idempotencyKey: `msg:${messageId}${BUTTONS_ROW_SUFFIX}`,
        kind: "dm",
        identityId: identity.id,
        body,
        sourceMessageId: messageId,
      },
    ]);
}
