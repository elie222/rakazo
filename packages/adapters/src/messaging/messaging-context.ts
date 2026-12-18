import type { PrismaClient } from "@rakazo/db";
import { isPrivateBot } from "@rakazo/db";

/**
 * Executor dep answering "does this chat reach a chat app?" — one indexed query
 * per run, and none when the messaging surface is absent.
 */
export function createMessagingContextLoader(prisma: PrismaClient) {
  return {
    hasIdentity: async (
      bot: { id: string; userId: string; conversationMode: string },
      privateMemberUserId: string | null,
    ): Promise<boolean> => {
      // A private bot's shared chat belongs to no one's chat app.
      const userId = privateMemberUserId ?? (isPrivateBot(bot) ? null : bot.userId);
      if (!userId) return false;
      const identity = await prisma.messagingIdentity.findUnique({
        where: { botId_userId: { botId: bot.id, userId } },
        select: { id: true },
      });
      return identity !== null;
    },
  };
}
