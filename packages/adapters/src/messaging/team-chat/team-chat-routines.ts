import type { TeamChatMessageKind } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  inboundDeliveryClientNonce,
  messagingWakeIdempotencyKey,
} from "../../webhooks/inbound-delivery.js";
import { wakeMessageRoutines } from "../message-routines.js";
import type { TeamChatMessage, TranscriptFiles } from "./team-chat.js";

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
  return wakeMessageRoutines(
    deps,
    { ...conversation, threadId: conversation.thread.id },
    {
      provider: conversation.provider,
      handle: message.providerEventId,
      isDirect: message.kind === "direct",
      kind: message.kind as TeamChatMessageKind,
      from: message.senderId,
      fromLabel: message.senderName,
      channelName: conversation.displayName,
      content: message.content,
      mediaUrl: null,
      attachments: files.artifacts,
    },
    { externalMessageId: message.id, ...files },
  );
}
