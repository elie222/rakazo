import type { Prisma, PrismaClient } from "@rakazo/db";
import { ChatMovedError, ensureMemberThread, isOwnerRole, isPrivateBot } from "@rakazo/db";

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
  if (!isPrivateBot(shared.bot ?? {})) return { id: shared.id, memberUserId: null };
  return { id: await ensureMemberThread(prisma, owner), memberUserId: owner.userId };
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
/** A caller's refusal, like any chat move, not a server failure. */
export class OwnerChatMovedError extends ChatMovedError {
  override readonly name = "OwnerChatMovedError";
}

type ChatTx = Pick<Prisma.TransactionClient, "thread" | "spaceMember" | "$queryRaw">;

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
  tx: ChatTx,
  target: BotChatTarget,
  requireBotOwner: boolean,
): Promise<boolean> {
  // Hold the bot row FOR SHARE (after sendUserMessage's thread lock, matching assertBotIdleForModeSwitch's
  // thread -> bot lock order) so a concurrent mode switch cannot commit between check and write.
  const [bot] = await tx.$queryRaw<
    Array<{ conversationMode: string; userId: string; access?: string | null }>
  >`
    SELECT "conversationMode", "userId", "access" FROM bots
    WHERE id = ${target.botId} AND "spaceId" = ${target.spaceId}
    FOR SHARE`;
  if (!bot) return false;
  const thread = await tx.thread.findUnique({
    where: { id: target.threadId },
    select: { botId: true, memberBotId: true, memberUserId: true },
  });
  if (!thread) return false;
  // A shared chat reaches its owner's own events alone: a member's link ends with the switch.
  if (thread.botId === target.botId)
    return !target.privateOnly && bot.userId === target.userId && !isPrivateBot(bot);
  if (
    thread.memberBotId !== target.botId ||
    thread.memberUserId !== target.userId ||
    !isPrivateBot(bot) ||
    (requireBotOwner && bot.userId !== target.userId)
  )
    return false;
  const member = await tx.spaceMember.findFirst({
    where: { spaceId: target.spaceId, userId: target.userId },
    select: { id: true, role: true },
  });
  if (!member) return false;
  if (
    bot.access === "selected" &&
    bot.userId !== target.userId &&
    !isOwnerRole(member.role ?? "")
  ) {
    const [allowed] = await tx.$queryRaw<Array<{ botId: string }>>`
      SELECT "botId" FROM "bot_members"
      WHERE "botId" = ${target.botId} AND "spaceId" = ${target.spaceId} AND "userId" = ${target.userId}
      LIMIT 1`;
    if (!allowed) return false;
  }
  return true;
}

export async function isOwnerChat(tx: ChatTx, target: BotChatTarget): Promise<boolean> {
  return matchesBotChat(tx, target, true);
}

/**
 * Whether a thread is still the chat a linked messaging sender's messages reach on the bot, read
 * inside the send's transaction so a mode switch committed meanwhile is never bypassed.
 */
export async function isLinkedChat(tx: ChatTx, target: BotChatTarget): Promise<boolean> {
  return matchesBotChat(tx, target, false);
}
