import type { PrismaClient } from "@rakazo/db";

/**
 * The bots whose words fill a chat: the group's members, or the bot alone in its own chat. A bot
 * may only reach another that exactly the same people see as all of them, so nothing it says
 * reaches anyone new and nobody outside its people can wake the other.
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
    where: { groupId: thread.groupId },
    select: { botId: true },
  });
  return [...new Set([botId, ...members.map((member) => member.botId)])];
}
