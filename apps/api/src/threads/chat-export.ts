import type { ThreadMessage } from "@rakazo/contracts";
import { ClientError, isDeliveryMessage, isPeerReceiptBlocks } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { historyMessageText } from "@rakazo/db";
import { loadAllMessages } from "./thread-message-pages.js";
import type { ThreadTarget } from "./thread-target.js";

const EXPORT_MESSAGE_PAGE_SIZE = 500;
/** Bounds the history one export holds in memory; a longer chat is refused before it is read. */
const EXPORT_MAX_MESSAGES = 20_000;

class ChatTooLongError extends ClientError {
  constructor() {
    super("UNPROCESSABLE_CONTENT", "This chat is too long to export", "chat_too_long");
  }
}

/** `ada-chat.md`: the chat's name in any script, `chat.md` when it has no letters or digits. */
export function chatExportFileName(name: string): string {
  const slug = name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug ? `${slug}-chat.md` : "chat.md";
}

/**
 * The chat as Markdown, oldest first: each message's sender, time and text, then its files.
 * Only conversational text, as every history export writes it; tool activity, cards and
 * bot-to-bot receipts are left out.
 */
export function chatMarkdown(
  title: string,
  messages: readonly ThreadMessage[],
  botName: (botId: string | undefined) => string | undefined,
): string {
  const sections = messages.flatMap((message) => {
    if (isDeliveryMessage(message.blocks) || isPeerReceiptBlocks(message.blocks)) return [];
    const text = historyMessageText(message.blocks).trim();
    const files = message.blocks.flatMap((block) =>
      block.kind === "file" || block.kind === "image" ? [`- ${block.name}`] : [],
    );
    if (!text && files.length === 0) return [];
    const sender = (message.role === "user" ? message.author?.name : botName(message.botId)) ?? "—";
    const time = `${message.createdAt.slice(0, 16).replace("T", " ")} UTC`;
    return [
      [`**${oneLine(sender)}** · ${time}`, text, files.join("\n")].filter(Boolean).join("\n\n"),
    ];
  });
  return `${[`# ${oneLine(title)}`, ...sections].join("\n\n")}\n`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The chat the target names, as its Markdown file. The caller has already checked it can read it. */
export async function exportChat(prisma: PrismaClient, spaceId: string, target: ThreadTarget) {
  const title = target.kind === "bot" ? target.bot.name : target.groupName;
  if (
    (await prisma.message.count({ where: { threadId: target.threadId } })) > EXPORT_MAX_MESSAGES
  ) {
    throw new ChatTooLongError();
  }
  const messages = await loadAllMessages(prisma, target.threadId, EXPORT_MESSAGE_PAGE_SIZE, {
    includePeerRuns: false,
  });
  const names = new Map(
    (
      await prisma.bot.findMany({
        where: {
          spaceId,
          id: { in: [...new Set(messages.flatMap((m) => (m.botId ? [m.botId] : [])))] },
        },
        select: { id: true, name: true },
      })
    ).map((bot) => [bot.id, bot.name]),
  );
  return {
    fileName: chatExportFileName(title),
    markdown: chatMarkdown(
      title,
      messages,
      (botId) =>
        (botId ? names.get(botId) : undefined) ?? (target.kind === "bot" ? title : undefined),
    ),
  };
}
