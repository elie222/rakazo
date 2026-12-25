import type { PrismaClient } from "@rakazo/db";

/** The name of the bot that wrote a message; undefined for a person's message or none. */
export async function messageBotName(
  prisma: Pick<PrismaClient, "message" | "bot">,
  messageId: string | null,
): Promise<string | undefined> {
  if (!messageId) return undefined;
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: { botId: true },
  });
  if (!message?.botId) return undefined;
  const bot = await prisma.bot.findUnique({
    where: { id: message.botId },
    select: { name: true },
  });
  return bot?.name;
}
