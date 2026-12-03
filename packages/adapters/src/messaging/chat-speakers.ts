import type { PrismaClient } from "@rakazo/db";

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
