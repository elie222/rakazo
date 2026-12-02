import type { MessageBlock, ReplyPreview } from "@rakazo/contracts";
import { droppedTableHtmlText, linkLabel, truncateReplyQuote } from "@rakazo/contracts";
import { toText } from "hast-util-to-text";
import { toHast } from "mdast-util-to-hast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { isQuestionAskBlock } from "../asks/ask-kind.js";
import { blocksToAgentHistoryText } from "./attachments.js";
import {
  compactReplyExcerpt,
  isQuotesOnlyMessage,
  MAX_QUOTABLE_SOURCE_LENGTH,
  replyAttachment,
} from "./message-replies.js";
import { isDeliveryMessage } from "./message-visibility.js";

const markdownParser = unified().use(remarkParse).use(remarkGfm);

export { MAX_QUOTABLE_SOURCE_LENGTH } from "./message-replies.js";

type MdastNode = { type?: string; value?: string; url?: string; children?: MdastNode[] };

/* The web renderer salvages <br> and <img alt> text inside table cells
   (preserveSkippedTableText in @rakazo/chat-ui). Both sides share
   droppedTableHtmlText from @rakazo/contracts so a quote of a rendered cell
   validates against the same canonical text. */
function salvageSkippedTableHtml(node: MdastNode, insideCell = false): void {
  const inCell = insideCell || node.type === "tableCell";
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    if (inCell && child.type === "html") {
      const value = droppedTableHtmlText(child.value ?? "");
      return value === null ? child : { type: "text", value };
    }
    salvageSkippedTableHtml(child, inCell);
    return child;
  });
}

/* Web and mobile draw a bare URL as a short label (`docs.example.com/guide`), so that is the
   text a selection holds. linkLabel is the same rule the renderers use. */
function shortenBareLinks(node: MdastNode): void {
  const [only] = node.children ?? [];
  if (node.type === "link" && node.url && only?.type === "text" && node.children?.length === 1) {
    only.value = linkLabel(only.value ?? "", node.url);
  }
  for (const child of node.children ?? []) shortenBareLinks(child);
}

type NormalizedText = {
  text: string;
  starts: number[];
  ends: number[];
};

/**
 * Render Markdown to the text exposed by the web renderer, without UI chrome.
 * `shortLinks` shows bare URLs as the labels the apps draw; the default keeps the address.
 */
export function visibleTextFromMarkdown(markdown: string, shortLinks = false): string {
  const mdast = markdownParser.parse(markdown);
  salvageSkippedTableHtml(mdast as MdastNode);
  if (shortLinks) shortenBareLinks(mdast as MdastNode);
  return toText(toHast(mdast));
}

function normalizeWithOffsets(value: string): NormalizedText {
  const source = value.normalize("NFC");
  const starts: number[] = [];
  const ends: number[] = [];
  let text = "";
  let whitespaceStart: number | undefined;

  for (let index = 0; index < source.length; index++) {
    const char = source[index] ?? "";
    if (/\s/u.test(char)) {
      whitespaceStart ??= index;
      continue;
    }
    if (whitespaceStart !== undefined && text) {
      text += " ";
      starts.push(whitespaceStart);
      ends.push(index);
    }
    whitespaceStart = undefined;
    text += char;
    starts.push(index);
    ends.push(index + 1);
  }

  return { text, starts, ends };
}

function cleanVisibleExcerpt(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[^\S\r\n]+/gu, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Read a message's quotable text once and return a check that resolves an untrusted
 * selected-text hint to an authoritative excerpt of it. Only persisted text blocks are quotable;
 * the format must match their renderer. Punctuation and case stay significant.
 */
export function messageQuoteMatcher(
  blocks: MessageBlock[],
  format: "markdown" | "plain-text",
): (quoteHint: string) => string | undefined {
  const none = () => undefined;
  // A delivery's text is the bot's hidden prompt, never quoted.
  if (isDeliveryMessage(blocks)) return none;
  const textBlocks = blocks.filter(
    (block): block is Extract<MessageBlock, { kind: "text" }> => block.kind === "text",
  );
  let sourceLength = 0;
  for (const block of textBlocks) {
    sourceLength += block.text.length;
    if (sourceLength > MAX_QUOTABLE_SOURCE_LENGTH) return none;
  }
  const forms = textBlocks.flatMap((block) => {
    // A selection holds the label the apps draw for a bare URL; the address itself still counts.
    const variants =
      format === "markdown"
        ? [visibleTextFromMarkdown(block.text, true), visibleTextFromMarkdown(block.text)]
        : [block.text];
    return [...new Set(variants)].map((form) => {
      const visible = form.normalize("NFC");
      return { visible, canonical: normalizeWithOffsets(visible) };
    });
  });
  return (quoteHint) => {
    const hint = normalizeWithOffsets(truncateReplyQuote(quoteHint.trim())).text;
    if (!hint) return undefined;
    for (const { visible, canonical } of forms) {
      const match = canonical.text.indexOf(hint);
      if (match < 0) continue;

      const start = canonical.starts[match];
      const end = canonical.ends[match + hint.length - 1];
      if (start === undefined || end === undefined) continue;
      // The cleaned slice can exceed the cap when the hint collapsed whitespace
      // runs; cap rather than drop, matching capture-time truncation.
      return truncateReplyQuote(cleanVisibleExcerpt(visible.slice(start, end)));
    }
    return undefined;
  };
}

/** A compact server-owned preview; text takes priority over cards and attachments. */
export function messageReplyExcerpt(blocks: MessageBlock[], role: string): string {
  for (const block of [
    ...blocks.filter((block) => block.kind === "text"),
    ...blocks.filter((block) => block.kind === "channel_message"),
    ...blocks.filter(isQuestionAskBlock),
    ...blocks.filter(
      (block) =>
        block.kind !== "text" && block.kind !== "channel_message" && !isQuestionAskBlock(block),
    ),
  ]) {
    const source = replyBlockText(block).slice(0, MAX_QUOTABLE_SOURCE_LENGTH);
    const visible =
      block.kind === "text" && role !== "user" ? visibleTextFromMarkdown(source) : source;
    const excerpt = compactReplyExcerpt(visible);
    if (excerpt) return excerpt;
  }
  return "";
}

function replyBlockText(block: MessageBlock): string {
  switch (block.kind) {
    case "text":
    case "ask":
    case "channel_message":
    case "computer":
    case "meta":
    case "progress":
    case "handoff":
    case "bot_message_sent":
    case "bot_message_received":
      return block.text;
    case "choice":
      return block.question;
    case "card":
      return block.lines.map((line) => `${line.k}: ${line.v}`).join(", ");
    case "steps":
      return block.steps.map((step) => step.label).join(", ");
    case "voice_call":
    case "cloud_agent":
    case "page":
      return block.title;
    case "call_request":
      return block.reason;
    case "subagent":
      return block.name || block.task;
    case "child_bot":
    case "skill_draft":
    case "connect":
    case "app_connect":
    case "mcp_approval":
    case "chart":
    case "routine_event":
      return block.name;
    case "app":
      return block.server;
    case "tool_question":
      return block.question.source;
    case "feedback_receipt":
      return block.description;
    case "import_setup":
      if (block.undone) return "";
      return block.items.map((item) => ("name" in item ? item.name : item.title)).join(", ");
    case "image":
    case "file":
      return block.name || blocksToAgentHistoryText([block]);
    case "delivery":
      return "";
  }
}

/** A message that is only page cards: replies to it name the page rather than quote its text. */
export function isPageCardMessage(blocks: readonly { kind: string }[]): boolean {
  return blocks.length > 0 && blocks.every((block) => block.kind === "page");
}

/**
 * UI previews keep attachment labels separate from agent-history descriptions. A message made
 * only of quotes has no text of its own, so its first quote stands in for it.
 */
export function messageReplyPreview(
  blocks: MessageBlock[],
  role: ReplyPreview["role"],
  botId?: string,
  author?: ReplyPreview["author"],
  quoted?: string | null,
): ReplyPreview {
  // A delivery's prompt and files stay hidden, even from a reply to it.
  if (isDeliveryMessage(blocks)) return { role, botId, ...(author ? { author } : {}), text: "" };
  const attachment = replyAttachment(blocks);
  const caption = messageReplyExcerpt(
    blocks.filter((block) => block.kind !== "image" && block.kind !== "file"),
    role,
  );
  const text =
    caption ||
    (attachment?.kind === "file" ? attachment.name : "") ||
    (isQuotesOnlyMessage({ blocks, replyQuote: quoted }) ? compactReplyExcerpt(quoted ?? "") : "");
  const page = isPageCardMessage(blocks);
  return {
    role,
    botId,
    ...(author ? { author } : {}),
    text,
    ...(attachment ? { attachment } : {}),
    ...(page ? { page } : {}),
  };
}
