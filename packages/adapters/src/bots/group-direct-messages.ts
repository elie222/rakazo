import { truncatePlainText } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { isPrivateBot, readMessageBlocks } from "@rakazo/db";

/** Enough for a bot to recall what it told the group's members, not to reread whole exchanges. */
const GROUP_DIRECT_MESSAGES_MAX = 8;
const GROUP_DIRECT_MESSAGE_MAX_LENGTH = 600;
/** Rows read from the bot's chat to find its latest exchanges with the group's members. */
const GROUP_DIRECT_MESSAGES_LOOKBACK = 50;

type GroupDirectMessage = {
  at: string;
  direction: "sent" | "received";
  bot: string;
  text: string;
};

/**
 * The bot's latest messages to and from the group's other members, read from its own chat, so a
 * reply in the group does not deny them. Only a shared chat that every Space member can open is
 * read: a member's private chat or a bot restricted to selected members stays out of the group.
 */
export async function loadGroupDirectMessages(
  prisma: Pick<PrismaClient, "bot" | "chatGroupMember" | "message">,
  groupId: string,
  botId: string,
): Promise<GroupDirectMessage[]> {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { conversationMode: true, access: true, thread: { select: { id: true } } },
  });
  if (!bot?.thread || isPrivateBot(bot) || bot.access === "selected") return [];
  const members = await prisma.chatGroupMember.findMany({
    where: { groupId, botId: { not: botId }, bot: { archivedAt: null } },
    select: { botId: true },
  });
  const peers = new Set(members.map((member) => member.botId));
  if (!peers.size) return [];
  const rows = await prisma.message.findMany({
    where: {
      threadId: bot.thread.id,
      OR: [
        { blocks: { array_contains: [{ kind: "bot_message_sent" }] } },
        { blocks: { array_contains: [{ kind: "bot_message_received" }] } },
      ],
    },
    orderBy: { seq: "desc" },
    take: GROUP_DIRECT_MESSAGES_LOOKBACK,
    select: { id: true, blocks: true, createdAt: true },
  });
  const found: GroupDirectMessage[] = [];
  for (const row of rows) {
    for (const block of readMessageBlocks(row).blocks) {
      const exchange =
        block.kind === "bot_message_sent" && peers.has(block.toBotId)
          ? { direction: "sent" as const, bot: block.toBotName, text: block.text }
          : block.kind === "bot_message_received" && peers.has(block.fromBotId)
            ? { direction: "received" as const, bot: block.fromBotName, text: block.text }
            : undefined;
      if (!exchange) continue;
      found.push({
        at: row.createdAt.toISOString(),
        ...exchange,
        text: truncatePlainText(exchange.text.trim(), GROUP_DIRECT_MESSAGE_MAX_LENGTH),
      });
    }
    if (found.length >= GROUP_DIRECT_MESSAGES_MAX) break;
  }
  return found.slice(0, GROUP_DIRECT_MESSAGES_MAX).reverse();
}
