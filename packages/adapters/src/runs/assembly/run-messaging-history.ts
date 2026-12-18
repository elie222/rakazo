import { isMessagingChannelRun, messagingChannelId } from "@rakazo/core";
import type { PrismaClient, Run } from "@rakazo/db";
import { readMessageBlocks } from "@rakazo/db";

export async function loadMessagingHistoryScope(
  prisma: PrismaClient,
  run: Pick<Run, "id" | "trigger" | "sourceMessageId">,
) {
  const messagingSource =
    run.trigger === "messaging" && run.sourceMessageId
      ? await prisma.message.findUnique({
          where: { id: run.sourceMessageId },
          select: {
            id: true,
            blocks: true,
            clientNonce: true,
            thread: { select: { externalConversationId: true } },
            sourceRuns: {
              where: { id: run.id },
              select: {
                externalMessage: {
                  select: { externalConversationId: true, replyThreadId: true, kind: true },
                },
              },
            },
          },
        })
      : null;
  const source = messagingSource ? readMessageBlocks(messagingSource) : undefined;
  const sourceBlocks = source?.blocks;
  const channelId = messagingChannelId(sourceBlocks);
  // A source that lost entries may have lost its channel marker: the run gets a channel's
  // limits, and its reply is not sent to a chat app (see MessagingDelivery.deliverRun).
  const messagingChannelRun =
    isMessagingChannelRun(run.trigger, sourceBlocks) || source?.intact === false;
  // The room's latest destination may already belong to a different parent. Use the
  // event claimed by this run. Ambient decisions intentionally cover a whole room.
  const roomId = messagingSource?.thread?.externalConversationId;
  const waking = messagingSource?.sourceRuns?.[0]?.externalMessage;
  const missingEvent = roomId && waking?.externalConversationId !== roomId;
  const replyThreadId =
    roomId && !missingEvent && !messagingChannelRun && waking?.kind !== "ambient"
      ? (waking?.replyThreadId ?? undefined)
      : undefined;
  // Without the marker or the event, read only the waking message and offer no history tools.
  const unknownChannelSourceId =
    (messagingChannelRun && !channelId) || missingEvent ? messagingSource?.id : undefined;
  return {
    sourceClientNonce: messagingSource?.clientNonce,
    sourceBlocks,
    channelId,
    messagingChannelRun,
    replyThreadId,
    unknownChannelSourceId,
    isolatedHistory: Boolean(replyThreadId || unknownChannelSourceId),
  };
}
