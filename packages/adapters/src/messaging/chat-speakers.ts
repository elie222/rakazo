import type { PrismaClient } from "@rakazo/db";
import { BOT_ACCESS_SELECTED } from "@rakazo/db";

/**
 * Every bot that speaks in `threadId`: the bot itself for a direct chat, or every active bot in
 * the group for a group chat. Used so cross-bot actions measure the chat's audience, not only the
 * bot invoking the tool.
 */
export async function chatSpeakers(
  prisma: Pick<PrismaClient, "thread" | "chatGroupMember">,
  botId: string,
  threadId: string,
): Promise<string[]> {
  const thread = await prisma.thread.findUnique({
    where: { id: threadId },
    select: { groupId: true },
  });
  if (!thread?.groupId) return [botId];
  const members = await prisma.chatGroupMember.findMany({
    where: { groupId: thread.groupId, bot: { archivedAt: null } },
    select: { botId: true },
  });
  return [...new Set([botId, ...members.map((member) => member.botId)])];
}

/**
 * Whether the bot, or any bot speaking with it in its group chat, is shared with only chosen
 * people. Read now rather than from a run's snapshot, so narrowing a bot takes effect at once.
 */
export async function chatSharedWithChosenPeople(
  prisma: Pick<PrismaClient, "bot" | "chatGroupMember">,
  botId: string,
  groupId: string | null | undefined,
): Promise<boolean> {
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { access: true } });
  if (bot?.access === BOT_ACCESS_SELECTED) return true;
  if (!groupId) return false;
  const restricted = await prisma.chatGroupMember.count({
    where: { groupId, bot: { archivedAt: null, access: BOT_ACCESS_SELECTED } },
  });
  return restricted > 0;
}
