import type { PrismaClient } from "@rakazo/db";

/**
 * Executor dep answering "does this person reach this bot from a chat app?" —
 * one indexed query per run, and none when the messaging surface is absent.
 */
export function createMessagingContextLoader(prisma: PrismaClient) {
  return {
    hasIdentity: async (botId: string, userId: string): Promise<boolean> =>
      Boolean(
        await prisma.messagingIdentity.findUnique({
          where: { botId_userId: { botId, userId } },
          select: { id: true },
        }),
      ),
  };
}
