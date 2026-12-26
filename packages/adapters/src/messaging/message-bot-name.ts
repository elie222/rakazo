import type { MessagingPlatformDescriptor } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";

/** The name of the bot that wrote a message, when the platform shows custom sender names. */
export async function messageBotName(
  prisma: Pick<PrismaClient, "message" | "bot">,
  platform: MessagingPlatformDescriptor | undefined,
  row: { sourceMessageId: string | null },
  source?: { botId: string | null } | null,
): Promise<string | undefined> {
  if (!platform?.capabilities.customSenderName) return undefined;
  const botId =
    source !== undefined
      ? source?.botId
      : row.sourceMessageId
        ? (
            await prisma.message.findUnique({
              where: { id: row.sourceMessageId },
              select: { botId: true },
            })
          )?.botId
        : null;
  if (!botId) return undefined;
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { name: true },
  });
  return bot?.name;
}
