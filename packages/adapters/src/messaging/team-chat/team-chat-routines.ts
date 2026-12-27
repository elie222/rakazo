import type { MessagingInboundMessage, TeamChatMessageKind } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { accountDeactivated } from "@rakazo/db";
import {
  inboundDeliveryClientNonce,
  messagingWakeIdempotencyKey,
} from "../../webhooks/inbound-delivery.js";
import { providerOfThreadId } from "../chat-sdk-surface.js";
import { wakeMessageRoutines } from "../message-routines.js";
import type { TeamChatMessage, TranscriptFiles } from "./team-chat.js";

/**
 * TeamChat engagement can still receive the message, but unattended
 * message-routine wakes reuse the personal-line approval boundary:
 * linked identity for DMs; approved channel member when we have membership
 * state; otherwise a linked identity so public-channel strangers cannot start
 * active routines.
 */
export async function teamChatSenderCanWakeMessageRoutines(
  deps: { prisma: PrismaClient },
  event: Pick<
    MessagingInboundMessage,
    "provider" | "from" | "isDirect" | "threadId" | "senderIsBot"
  >,
): Promise<boolean> {
  if (event.senderIsBot) return false;

  const linkedIdentity = await deps.prisma.messagingIdentity.findUnique({
    where: { provider_address: { provider: event.provider, address: event.from } },
    select: { id: true, userId: true },
  });
  // A deactivated person counts as unlinked: like anyone in the workspace, never as themselves.
  if (linkedIdentity && (await accountDeactivated(deps.prisma, linkedIdentity.userId)))
    return false;

  if (event.isDirect) return Boolean(linkedIdentity);

  const channel = await deps.prisma.messagingChannel.findUnique({
    where: { threadId: event.threadId },
    select: { id: true },
  });
  if (channel) {
    const member = await deps.prisma.messagingChannelMember.findUnique({
      where: { channelId_address: { channelId: channel.id, address: event.from } },
      select: { status: true },
    });
    return member?.status === "approved";
  }

  // Pure TeamChat workspace rooms have no personal membership ledger.
  // Still require a linked sender before waking message routines.
  return Boolean(linkedIdentity);
}

/** Whether a routine already took the message. */
export async function routineWoken(
  prisma: PrismaClient,
  { externalConversation, providerEventId }: TeamChatMessage,
): Promise<boolean> {
  const threadId = externalConversation.thread?.id;
  if (!threadId) return false;
  const wake = await prisma.message.findUnique({
    where: {
      threadId_clientNonce: {
        threadId,
        clientNonce: inboundDeliveryClientNonce(
          "messaging",
          externalConversation.botId,
          messagingWakeIdempotencyKey(externalConversation.provider, providerEventId),
        ),
      },
    },
    select: { id: true },
  });
  return wake !== null;
}

/** Hands a recorded message to its routines; returns whether it is taken. */
export async function wakeTeamChatRoutines(
  deps: Parameters<typeof wakeMessageRoutines>[0],
  message: TeamChatMessage,
  files: TranscriptFiles,
): Promise<boolean> {
  const conversation = message.externalConversation;
  if (!conversation.thread) throw new Error("Team chat conversation has no Rakazo thread");
  const sender = {
    // The conversation is kept under its bridge's provider; the chat's id names the app it is on.
    provider: providerOfThreadId(conversation.conversationId),
    threadId: conversation.conversationId,
    isDirect: message.kind === "direct",
    from: message.senderId,
  };
  return wakeMessageRoutines(
    deps,
    { ...conversation, threadId: conversation.thread.id },
    {
      ...sender,
      handle: message.providerEventId,
      kind: message.kind as TeamChatMessageKind,
      fromLabel: message.senderName,
      channelName: conversation.displayName,
      content: message.content,
      mediaUrl: null,
      attachments: files.artifacts,
    },
    {
      deliveryProvider: conversation.provider,
      externalMessageId: message.id,
      mayStart: () => teamChatSenderCanWakeMessageRoutines(deps, sender),
      ...files,
    },
  );
}
