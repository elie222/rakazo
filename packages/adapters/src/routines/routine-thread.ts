import type { PrismaClient } from "@rakazo/db";
import { ensureMemberThread, isPrivateBot } from "@rakazo/db";

/**
 * The thread a routine runs in when it is not the bot's own chat: the group chat it was made in,
 * while that group is not archived and the bot is still a member. Null means the bot's own thread.
 * A scheduled tick and Run now both ask this, so they always pick the same chat.
 */
export async function routineGroupThreadId(
  prisma: Pick<PrismaClient, "thread">,
  routine: { threadId: string | null; spaceId: string },
  botId: string,
): Promise<string | null> {
  if (!routine.threadId) return null;
  const thread = await prisma.thread.findFirst({
    where: {
      id: routine.threadId,
      spaceId: routine.spaceId,
      OR: [{ botId }, { group: { archivedAt: null, members: { some: { botId } } } }],
    },
    select: { id: true },
  });
  return thread?.id ?? null;
}

/**
 * The chat a routine runs and posts in. On a private bot: its group's while it has one, else its
 * member's own chat (the creator's, for a routine from before the bot went private). On a shared
 * bot: its group's or the shared chat, except a routine made in a private chat, which runs
 * nowhere until the bot is private again so its member's work never lands in the shared chat.
 */
export async function routineHomeThreadId(
  prisma: Pick<PrismaClient, "thread" | "bot">,
  routine: {
    threadId: string | null;
    spaceId: string;
    userId: string;
    memberUserId: string | null;
  },
  /** The bot, or the bot as the caller already read it with its mode and shared chat. */
  botOrId: string | { id: string; conversationMode: string; thread: { id: string } | null },
): Promise<string | null> {
  const botId = typeof botOrId === "string" ? botOrId : botOrId.id;
  const bot =
    typeof botOrId === "string"
      ? await prisma.bot.findFirst({
          where: { id: botId, spaceId: routine.spaceId },
          select: { conversationMode: true, thread: { select: { id: true } } },
        })
      : botOrId;
  if (!bot) return null;
  if (isPrivateBot(bot)) {
    const group = routine.threadId
      ? await prisma.thread.findFirst({
          where: {
            id: routine.threadId,
            spaceId: routine.spaceId,
            group: { archivedAt: null, members: { some: { botId } } },
          },
          select: { id: true },
        })
      : null;
    return (
      group?.id ??
      ensureMemberThread(prisma, {
        spaceId: routine.spaceId,
        userId: routine.memberUserId ?? routine.userId,
        botId,
      })
    );
  }
  if (routine.memberUserId) return null;
  return (await routineGroupThreadId(prisma, routine, botId)) ?? bot.thread?.id ?? null;
}
