import type { PrismaClient } from "@rakazo/db";
import { ensureMemberThread, isPrivateBot } from "@rakazo/db";

/**
 * The chat a person's own outside messages reach on their bot: its shared chat, or their own
 * private chat when the bot gives each member one.
 */
export async function linkedChatThread(
  prisma: Pick<PrismaClient, "thread">,
  owner: { spaceId: string; userId: string; botId: string },
): Promise<{ id: string } | null> {
  const shared = await prisma.thread.findFirst({
    where: { botId: owner.botId },
    select: { id: true, bot: { select: { conversationMode: true } } },
  });
  if (!shared) return null;
  return {
    id: await ownerChatThreadId(prisma, {
      id: owner.botId,
      spaceId: owner.spaceId,
      userId: owner.userId,
      conversationMode: shared.bot?.conversationMode,
      thread: shared,
    }),
  };
}

/** The chat its owner's own events reach on a bot already read with its mode and shared chat. */
export async function ownerChatThreadId(
  prisma: Pick<PrismaClient, "thread">,
  bot: {
    id: string;
    spaceId: string;
    userId: string;
    conversationMode?: string | null;
    thread: { id: string };
  },
): Promise<string> {
  if (!isPrivateBot(bot)) return bot.thread.id;
  return ensureMemberThread(prisma, { spaceId: bot.spaceId, userId: bot.userId, botId: bot.id });
}
