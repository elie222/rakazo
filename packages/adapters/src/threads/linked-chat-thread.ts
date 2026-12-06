import type { Prisma, PrismaClient } from "@rakazo/db";
import { ensureMemberThread, isPrivateBot } from "@rakazo/db";

/**
 * The chat a person's own outside messages reach on their bot: its shared chat, or their own
 * private chat when the bot gives each member one.
 */
export async function linkedChatThread(
  prisma: Pick<PrismaClient, "thread">,
  owner: { spaceId: string; userId: string; botId: string },
): Promise<{ id: string; memberUserId: string | null } | null> {
  const shared = await prisma.thread.findFirst({
    where: { botId: owner.botId },
    select: { id: true, bot: { select: { conversationMode: true } } },
  });
  if (!shared) return null;
  const privateBot = isPrivateBot(shared.bot ?? {});
  return {
    id: await ownerChatThreadId(prisma, {
      id: owner.botId,
      spaceId: owner.spaceId,
      userId: owner.userId,
      conversationMode: shared.bot?.conversationMode,
      thread: shared,
    }),
    memberUserId: privateBot ? owner.userId : null,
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

type BotChatTarget = {
  threadId: string;
  botId: string;
  userId: string;
  spaceId: string;
  privateOnly?: boolean;
};

/**
 * Whether a thread is still the chat its owner's own events reach on the bot, read inside the
 * send's transaction so a mode switch or a departure committed meanwhile is seen.
 */
async function matchesBotChat(
  tx: Pick<Prisma.TransactionClient, "thread" | "spaceMember"> &
    Partial<Pick<Prisma.TransactionClient, "$queryRaw">>,
  target: BotChatTarget,
  requireBotOwner: boolean,
): Promise<boolean> {
  // Hold the bot row FOR SHARE (after sendUserMessage's thread lock, matching assertBotIdleForModeSwitch's
  // thread -> bot lock order) so a concurrent mode switch cannot commit between check and write.
  const lockedBot =
    typeof tx.$queryRaw === "function"
      ? (
          await tx.$queryRaw<Array<{ conversationMode: string; userId: string }>>`
            SELECT "conversationMode", "userId" FROM bots
            WHERE id = ${target.botId} AND "spaceId" = ${target.spaceId}
            FOR SHARE`
        )?.[0]
      : undefined;
  const mode = { select: { conversationMode: true, userId: true } } as const;
  const thread = await tx.thread.findUnique({
    where: { id: target.threadId },
    select: { botId: true, memberBotId: true, memberUserId: true, bot: mode, memberBot: mode },
  });
  if (!thread) return false;
  if (thread.botId === target.botId) {
    const bot = lockedBot ?? thread.bot;
    // A shared chat reaches its owner's own events alone: a member's link ends with the switch.
    return !target.privateOnly && bot?.userId === target.userId && !isPrivateBot(bot);
  }
  const bot = lockedBot ?? thread.memberBot;
  if (
    thread.memberBotId !== target.botId ||
    thread.memberUserId !== target.userId ||
    !bot ||
    !isPrivateBot(bot) ||
    (requireBotOwner && bot.userId !== target.userId)
  )
    return false;
  const member = await tx.spaceMember.findFirst({
    where: { spaceId: target.spaceId, userId: target.userId },
    select: { id: true },
  });
  return member !== null;
}

export async function isOwnerChat(
  tx: Pick<Prisma.TransactionClient, "thread" | "spaceMember"> &
    Partial<Pick<Prisma.TransactionClient, "$queryRaw">>,
  target: BotChatTarget,
): Promise<boolean> {
  return matchesBotChat(tx, target, true);
}

/**
 * Whether a thread is still the chat a linked messaging sender's messages reach on the bot, read
 * inside the send's transaction so a mode switch committed meanwhile is never bypassed.
 */
export async function isLinkedChat(
  tx: Pick<Prisma.TransactionClient, "thread" | "spaceMember"> &
    Partial<Pick<Prisma.TransactionClient, "$queryRaw">>,
  target: BotChatTarget,
): Promise<boolean> {
  return matchesBotChat(tx, target, false);
}
