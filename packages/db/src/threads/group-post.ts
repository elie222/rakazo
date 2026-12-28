import type { MessageBlock } from "@rakazo/contracts";
import type { Prisma } from "../database/client.js";
import { appendEventInTransaction } from "./event-write.js";
import { createThreadMessageInTransaction } from "./messages.js";

export async function touchGroupUpdatedAt(
  prisma: Pick<Prisma.TransactionClient, "chatGroup">,
  groupId: string,
) {
  await prisma.chatGroup.update({
    where: { id: groupId },
    data: { updatedAt: new Date() },
  });
}

/** A bot-authored group post has no source run link and never routes mentions to other bots. */
export async function writeGroupPost(
  tx: Prisma.TransactionClient,
  target: { groupId: string; threadId: string; spaceId: string; botId: string },
  blocks: MessageBlock[],
  clientNonce?: string,
) {
  const { threadId, spaceId, botId, groupId } = target;
  const message = await createThreadMessageInTransaction(tx, {
    threadId,
    role: "bot",
    blocks,
    botId,
    clientNonce,
  });
  const event = await appendEventInTransaction(tx, {
    spaceId,
    threadId,
    botId,
    type: "thread.message.created",
    payload: { messageId: message.id, seq: message.seq, role: "bot", blocks },
  });
  await touchGroupUpdatedAt(tx, groupId);
  return { messageId: message.id, threadId, eventSeq: event.seq };
}
