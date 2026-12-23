import type { MessagingPlatformDescriptor, MessagingSender } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";

/**
 * The bot an outgoing message is posted as, where the platform shows one: the author of the
 * message it carries, or for a notice about a person's message, the bot answering that
 * conversation. One that carries no message, such as a linking confirmation, is Rakazo's own, and
 * a group post already opens with whose bot wrote it.
 *
 * It has no picture: a bot's avatar is served only to signed-in members of its Space.
 */
export async function messageSender(
  prisma: Pick<PrismaClient, "message" | "bot">,
  { kind, sourceMessageId }: { kind: string; sourceMessageId: string | null },
  platform: Pick<MessagingPlatformDescriptor, "capabilities"> | undefined,
): Promise<{ sender?: MessagingSender }> {
  if (kind === "group" || !sourceMessageId || !platform?.capabilities.senderIdentity) return {};
  const source = await prisma.message.findUnique({
    where: { id: sourceMessageId },
    select: {
      botId: true,
      thread: { select: { externalConversation: { select: { botId: true } } } },
    },
  });
  const botId = source?.botId ?? source?.thread.externalConversation?.botId;
  if (!botId) return {};
  const bot = await prisma.bot.findUnique({ where: { id: botId }, select: { name: true } });
  return bot ? { sender: { name: bot.name } } : {};
}
