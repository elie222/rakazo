import type { ThreadMessage } from "@rakazo/contracts";
import { AGENT_IMPORT_ASK_ACTION_ID, MessageBlock } from "@rakazo/contracts";
import {
  askOptionLetter,
  ClientError,
  formatCompactDuration,
  isDeliveryMessage,
  isPeerReceiptBlocks,
  isQuestionAskBlock,
  isSecretAskBlock,
  MAX_RPC_RESPONSE_BYTES,
  productTextLines,
  resolveAskChoice,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { historyMessageText } from "@rakazo/db";
import { FOCUS_DISMISSED_ANSWER_ID } from "../account/onboarding.js";
import { exportBudget } from "../http/export-budget.js";
import { exportMessagePages } from "./thread-message-pages.js";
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
    .replace(/^-+/, "")
    .slice(0, 80)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/-+$/, "");
  return slug ? `${slug}-chat.md` : "chat.md";
}

type Block<K extends MessageBlock["kind"]> = Extract<MessageBlock, { kind: K }>;

/** An option as a Markdown task item, ticked when it is the one chosen. */
const option = (letter: string, label: string, chosen: boolean) =>
  `- [${chosen ? "x" : " "}] ${letter}. ${oneLine(label)}`;

/** A question struck through once it closed without an answer, as the card dims it. */
const closedText = (text: string, closed: boolean | undefined) =>
  closed ? `~~${oneLine(text)}~~` : text;

function askLines(block: Block<"ask">): string[] {
  // A secret card shows only what it asks for; the value never reaches the file.
  const closed = block.dismissed || block.expired;
  if (isSecretAskBlock(block)) {
    const mark = closed ? " ✕" : block.status === "answered" ? " ✓" : "";
    return [`🔒 ${oneLine(block.text)}${mark}`];
  }
  const answer = block.status === "answered" && !closed ? block.answer : undefined;
  const actions = block.actions?.filter((action) => action.id !== AGENT_IMPORT_ASK_ACTION_ID);
  const chosen = answer ? resolveAskChoice(answer, actions) : undefined;
  const text = closedText(block.text, closed);
  if (isQuestionAskBlock(block)) {
    if (block.questions) {
      return [
        ...block.questions.flatMap((question, index) => {
          const given = block.answers?.[index];
          const skipped = given && !given.selectedIds.length && !given.otherAnswer;
          return [
            `${index + 1}. ${oneLine(question.text)}`,
            question.options
              .map(({ id, label }, at) =>
                option(askOptionLetter(at), label, given?.selectedIds.includes(id) ?? false),
              )
              .join("\n"),
            given?.otherAnswer ? `> ${oneLine(given.otherAnswer)}` : skipped ? "> Skipped" : "",
          ];
        }),
        answer && !block.answers && !block.answerMessageId ? `> ${oneLine(answer)}` : "",
      ];
    }
    // A typed reply with its own message is already in the file.
    const reply = block.selectedIds
      ? block.otherAnswer
      : !chosen && !block.answerMessageId
        ? answer
        : undefined;
    const typed = answer && reply ? `> ${oneLine(reply)}` : "";
    const options = (actions ?? []).map((action, index) =>
      option(
        askOptionLetter(index),
        action.label,
        block.selectedIds?.includes(action.id) ?? action.id === chosen?.id,
      ),
    );
    return [text, options.join("\n"), typed];
  }
  if (!chosen) return [text];
  return [text, `${chosen.id === "deny" ? "✕" : "✓"} ${oneLine(chosen.label)}`];
}

const STATUS_MARK: Partial<Record<string, string>> = {
  connected: "✓",
  saved: "✓",
  finished: "✓",
  accepted: "✓",
  declined: "✕",
  dismissed: "✕",
  missed: "✕",
  failed: "✕",
  cancelled: "✕",
  expired: "✕",
  archived: "✕",
  deleted: "✕",
};

const titled = (glyph: string, title: string, status?: string) =>
  [`${glyph} **${oneLine(title)}**`, status && STATUS_MARK[status]].filter(Boolean).join(" ");

/** The routine row's change as a mark: the row's words are the app's own translated wording. */
const ROUTINE_CHANGE_MARK: Record<Block<"routine_event">["change"], string> = {
  created: "+",
  updated: "✎",
  enabled: "▶",
  disabled: "⏸",
  deleted: "✕",
  ended: "■",
};

const conversation = (block: MessageBlock) => [historyMessageText([block])];
const omitted = () => [];

/**
 * What each block adds to the export, as the chat shows it: only words the chat itself holds,
 * with marks for state. Tool activity, progress, deliveries and live tool views stay out.
 */
const BLOCK_MARKDOWN: { [K in MessageBlock["kind"]]: (block: Block<K>) => string[] } = {
  text: conversation,
  channel_message: conversation,
  bot_message_sent: conversation,
  bot_message_received: conversation,
  handoff: conversation,
  subagent: conversation,
  ask: askLines,
  // A dismissed choice leaves the chat.
  choice: (block) =>
    block.answerId === FOCUS_DISMISSED_ANSWER_ID
      ? []
      : [
          block.question,
          block.subtitle ?? "",
          block.options
            .map((choice) => option(choice.letter, choice.label, choice.id === block.answerId))
            .join("\n"),
        ],
  tool_question: (block) => [
    `**${oneLine(block.question.source)}** ${oneLine(block.question.message)} ${STATUS_MARK[block.status] ?? ""}`,
  ],
  card: (block) => [
    block.lines.map((line) => `✓ **${oneLine(line.k)}** → ${oneLine(line.v)}`).join("\n"),
  ],
  products: (block) => [
    productTextLines(block)
      .map((line) => `- ${line}`)
      .join("\n"),
  ],
  point_source: (block) => [titled("↖", `${block.app}: ${block.label}`)],
  page: (block) => [titled("📄", block.title)],
  chart: (block) => [titled("📊", block.name)],
  skill_draft: (block) => [titled("📋", block.name, block.status), block.goal],
  routine_event: (block) => [`${titled("↻", block.name)} ${ROUTINE_CHANGE_MARK[block.change]}`],
  // An answered call opens with the bot's spoken first sentence, as the call card shows it.
  call_request: (block) => [
    `📞 ${oneLine(block.reason)} ${STATUS_MARK[block.status] ?? ""}`,
    block.status === "answered" ? block.opening : "",
  ],
  voice_call: (block) => [
    block.durationSeconds === undefined
      ? ""
      : `📞 ${formatCompactDuration(block.durationSeconds * 1000)}`,
  ],
  // A call to a business: who, what for, and the agent's summary once it ended.
  phone_call: (block) => [
    `📞 ${oneLine(block.toLabel)}: ${oneLine(block.goal)}`,
    block.outcome ?? "",
  ],
  mcp_approval: (block) => [titled("🔌", block.name, block.status)],
  app_connect: (block) => [titled("🔌", block.name, block.status)],
  connect: (block) => [titled("🔌", block.name, block.status)],
  child_bot: (block) => [`@${oneLine(block.name)} ${STATUS_MARK[block.status] ?? ""}`],
  cloud_agent: (block) => [titled("💻", block.title, block.status), block.prUrl ?? block.url],
  feedback_receipt: (block) => [`✓ ${block.description}`],
  meta: (block) => [`_${oneLine(block.text)}_`],
  // chatMarkdown lists a message's files after its text.
  file: omitted,
  image: omitted,
  // Work in progress and tool views: their outcome is in the reply.
  progress: omitted,
  thinking: omitted,
  steps: omitted,
  computer: omitted,
  app: omitted,
  // The prompt that woke a bot, hidden in the chat too.
  delivery: omitted,
  // The first-run checklist of what an import brought over: setup, not conversation.
  import_setup: omitted,
  // Inline billing prompt to end a free trial early: setup, not conversation.
  trial_upgrade: omitted,
};

function blockParts<K extends MessageBlock["kind"]>(block: Block<K>): string[] {
  return (BLOCK_MARKDOWN[block.kind] as (block: Block<K>) => string[])(block);
}

function blockMarkdown(stored: MessageBlock): string {
  // Stored rows can hold an older block's shape or a kind this release does not know: those keep
  // only their text, as every export did before.
  const parsed = MessageBlock.safeParse(stored);
  return (
    (parsed.success ? blockParts(parsed.data) : [historyMessageText([stored])])
      // Keeps a block's leading indentation, which can be Markdown (an indented code block).
      .map((part) => part.replace(/^(\s*\n)+/, "").trimEnd())
      .filter(Boolean)
      .join("\n\n")
  );
}

/**
 * The chat as Markdown, oldest first: each message's sender, time and what its blocks show, then
 * its files. Tool activity and bot-to-bot receipts are left out.
 */
export function chatMarkdown(
  title: string,
  messages: readonly ThreadMessage[],
  botName: (botId: string | undefined) => string | undefined,
): string {
  return renderChat(title, chatSections(messages, botName));
}

function chatSections(
  messages: readonly ThreadMessage[],
  botName: (botId: string | undefined) => string | undefined,
  spend?: (section: string) => void,
) {
  return messages.flatMap((message) => {
    if (isDeliveryMessage(message.blocks) || isPeerReceiptBlocks(message.blocks)) return [];
    const text = message.blocks.map(blockMarkdown).filter(Boolean).join("\n\n");
    const files = message.blocks.flatMap((block) =>
      block.kind === "file" || block.kind === "image" ? [`- ${block.name}`] : [],
    );
    if (!text && files.length === 0) return [];
    const sender = (message.role === "user" ? message.author?.name : botName(message.botId)) ?? "—";
    const time = `${message.createdAt.slice(0, 16).replace("T", " ")} UTC`;
    const section = [`**${oneLine(sender)}** · ${time}`, text, files.join("\n")]
      .filter(Boolean)
      .join("\n\n");
    spend?.(section);
    return [section];
  });
}

function renderChat(title: string, sections: string[]) {
  return `${[`# ${oneLine(title)}`, ...sections].join("\n\n")}\n`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The chat the target names, as its Markdown file. The caller has already checked it can read it. */
export async function exportChat(
  prisma: PrismaClient,
  spaceId: string,
  target: ThreadTarget,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const title = target.kind === "bot" ? target.bot.name : target.groupName;
  if (
    (await prisma.message.count({ where: { threadId: target.threadId } })) > EXPORT_MAX_MESSAGES
  ) {
    throw new ChatTooLongError();
  }
  const { spend } = exportBudget(MAX_RPC_RESPONSE_BYTES, () => new ChatTooLongError());
  const names = new Map<string, string | undefined>();
  const pages: string[][] = [];
  for await (const messages of exportMessagePages(
    prisma,
    target.threadId,
    EXPORT_MESSAGE_PAGE_SIZE,
    { format: "markdown", signal },
  )) {
    const ids = new Set<string>();
    for (const message of messages) {
      if (message.botId && !names.has(message.botId)) ids.add(message.botId);
    }
    if (ids.size) {
      const bots = await prisma.bot.findMany({
        where: { spaceId, id: { in: [...ids] } },
        select: { id: true, name: true },
      });
      signal?.throwIfAborted();
      for (const id of ids) names.set(id, undefined);
      for (const bot of bots) names.set(bot.id, bot.name);
    }
    const sections = chatSections(
      messages,
      (botId) =>
        (botId ? names.get(botId) : undefined) ?? (target.kind === "bot" ? title : undefined),
      spend,
    );
    pages.push(sections);
  }
  const file = {
    fileName: chatExportFileName(title),
    markdown: renderChat(title, pages.reverse().flat()),
  };
  // Measured as the RPC body carries it: JSON escapes grow the Markdown past its own byte length.
  if (Buffer.byteLength(JSON.stringify({ json: file })) > MAX_RPC_RESPONSE_BYTES) {
    throw new ChatTooLongError();
  }
  return file;
}
