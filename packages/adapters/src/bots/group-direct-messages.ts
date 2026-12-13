import type { PrismaClient } from "@rakazo/db";
import { isPrivateBot, readMessageBlocks } from "@rakazo/db";

/** Enough for a bot to recall what it told the group's members, not to reread whole exchanges. */
const GROUP_DIRECT_MESSAGES_MAX = 8;
/** How far back in the bot's chat to look, so a long chat is not scanned whole on every turn. */
const GROUP_DIRECT_MESSAGES_LOOKBACK = 1_000;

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
 * Texts are whole, so the run can redact secrets before shortening them.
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
  const threadId = bot.thread.id;
  const latest = await prisma.message.findFirst({
    where: { threadId },
    orderBy: { seq: "desc" },
    select: { seq: true },
  });
  if (!latest) return [];
  const rows = await prisma.message.findMany({
    where: {
      threadId,
      seq: { gt: latest.seq - GROUP_DIRECT_MESSAGES_LOOKBACK },
      OR: [...peers].flatMap((peer) => [
        { blocks: { array_contains: [{ kind: "bot_message_sent", toBotId: peer }] } },
        { blocks: { array_contains: [{ kind: "bot_message_received", fromBotId: peer }] } },
      ]),
    },
    orderBy: { seq: "desc" },
    take: GROUP_DIRECT_MESSAGES_MAX,
    select: { id: true, blocks: true, createdAt: true },
  });
  const found: GroupDirectMessage[] = [];
  for (const row of rows) {
    for (const block of readMessageBlocks(row).blocks) {
      // Stored rows keep a kind's fields as written, so an older or damaged one is skipped.
      const exchange =
        block.kind === "bot_message_sent" && peers.has(block.toBotId)
          ? { direction: "sent" as const, bot: block.toBotName, text: block.text }
          : block.kind === "bot_message_received" && peers.has(block.fromBotId)
            ? { direction: "received" as const, bot: block.fromBotName, text: block.text }
            : undefined;
      if (typeof exchange?.text !== "string" || typeof exchange.bot !== "string") continue;
      found.push({ at: row.createdAt.toISOString(), ...exchange });
    }
  }
  return found.slice(0, GROUP_DIRECT_MESSAGES_MAX).reverse();
}
