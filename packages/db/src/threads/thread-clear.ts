import type { ProductEvent } from "@rakazo/contracts";
import type { Prisma } from "../database/client.js";

export interface ClearThreadInput {
  devTaskId?: string;
  spaceId: string;
  threadId: string;
  /** Event author and the bot-scoped target for one-to-one chats. */
  botId: string;
  groupId?: string;
  /** The member whose private chat with the bot this is; only they clear it. */
  memberUserId?: string;
}

export interface ClearThreadResult {
  event: ProductEvent;
  cancelledRunIds: string[];
  /** Stored files of the cleared replies' kept screenshots, for the caller to remove. */
  removedStorageKeys: string[];
  historyCompactionGeneration: number;
}

function clearTarget(input: ClearThreadInput) {
  if (input.groupId) return { groupId: input.groupId };
  if (input.devTaskId && input.memberUserId)
    return {
      devTaskBotId: input.botId,
      memberUserId: input.memberUserId,
      devTask: { id: input.devTaskId, ownerUserId: input.memberUserId, archivedAt: null },
    };
  if (input.memberUserId) return { memberBotId: input.botId, memberUserId: input.memberUserId };
  return { botId: input.botId };
}

export async function lockThreadForClear(tx: Prisma.TransactionClient, input: ClearThreadInput) {
  // Group before thread, the order every group writer uses (see lockSpaceGroup).
  if (input.groupId) {
    await tx.$queryRaw`
        SELECT id FROM chat_groups
        WHERE id = ${input.groupId} AND "spaceId" = ${input.spaceId}
        FOR NO KEY UPDATE`;
  }
  return tx.thread.update({
    where: {
      id: input.threadId,
      spaceId: input.spaceId,
      ...clearTarget(input),
    },
    // Takes the thread's row lock, as every message writer does; nothing in it changes.
    data: { nextMessageSeq: { increment: 0 } },
    select: { nextMessageSeq: true, historyCompactionGeneration: true, userId: true },
  });
}
