import type { PrismaClient } from "@rakazo/db";
import { ensureMemberThread, isPrivateBot } from "@rakazo/db";

/**
 * The chat a person's own outside messages reach on their bot: its shared chat, or their own
 * private chat when the bot gives each member one.
 */
export async function linkedChatThread(
  prisma: Pick<PrismaClient, "bot" | "thread">,
  owner: { spaceId: string; userId: string; botId: string },
): Promise<{ id: string } | null> {
  const bot = await prisma.bot.findFirst({
    where: { id: owner.botId, spaceId: owner.spaceId },
    select: { conversationMode: true, thread: { select: { id: true } } },
  });
  if (!bot) return null;
  if (!isPrivateBot(bot)) return bot.thread;
  return {
    id: await ensureMemberThread(prisma, {
      spaceId: owner.spaceId,
      userId: owner.userId,
      botId: owner.botId,
    }),
  };
}
