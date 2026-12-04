import type { Prisma, PrismaClient } from "@rakazo/db";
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

/** The owner's chat on a bot moved after it was read: its mode changed or the owner left. */
export class OwnerChatMovedError extends Error {
  override readonly name = "OwnerChatMovedError";
  constructor() {
    super("The owner's chat on this bot changed");
  }
}

/**
 * Whether a thread is still the chat its owner's own events reach on the bot, read inside the
 * send's transaction so a mode switch or a departure committed meanwhile is seen.
 */
export async function isOwnerChat(
  tx: Pick<Prisma.TransactionClient, "thread" | "spaceMember">,
  target: { threadId: string; botId: string; userId: string; spaceId: string },
): Promise<boolean> {
  const mode = { select: { conversationMode: true, userId: true } } as const;
  const thread = await tx.thread.findUnique({
    where: { id: target.threadId },
    select: { botId: true, memberBotId: true, memberUserId: true, bot: mode, memberBot: mode },
  });
  if (!thread) return false;
  if (thread.botId === target.botId) return Boolean(thread.bot) && !isPrivateBot(thread.bot ?? {});
  const bot = thread.memberBot;
  if (
    thread.memberBotId !== target.botId ||
    thread.memberUserId !== target.userId ||
    !bot ||
    !isPrivateBot(bot) ||
    bot.userId !== target.userId
  )
    return false;
  const member = await tx.spaceMember.findFirst({
    where: { spaceId: target.spaceId, userId: target.userId },
    select: { id: true },
  });
  return member !== null;
}
