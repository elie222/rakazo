import type { MessageBlock, ReplyPreview } from "@rakazo/contracts";
import {
  droppedTableHtmlText,
  linkLabel,
  truncateReplyQuote,
  visibleTranscriptBlock,
} from "@rakazo/contracts";
import { toText } from "hast-util-to-text";
import { toHast } from "mdast-util-to-hast";
import { isQuestionAskBlock } from "../asks/ask-kind.js";
import { chatParser, plainTextLinkParts, userMarkdown } from "../user-markdown/user-markdown.js";
import { blocksToAgentHistoryText } from "./attachments.js";
import { plainTextFromMarkdown } from "./markdown-plain.js";
import {
  compactReplyExcerpt,
  MAX_QUOTABLE_SOURCE_LENGTH,
  quotableTextBlocks,
  replyAttachment,
} from "./message-replies.js";
import { shownMessageText } from "./message-text.js";
import { isDeliveryMessage } from "./message-visibility.js";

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
  const mdast = chatParser.parse(markdown);
  salvageSkippedTableHtml(mdast as MdastNode);
  if (shortLinks) shortenBareLinks(mdast as MdastNode);
  return toText(toHast(mdast));
}

/* The phone draws a tag inside a line as it was typed and leaves out a block of HTML. */
function keepInlineHtml(node: MdastNode): void {
  for (const child of node.children ?? []) {
    if (child.type === "html" && !["root", "blockquote", "listItem"].includes(node.type ?? ""))
      child.type = "text";
    keepInlineHtml(child);
  }
}

/** One line of composed characters, so text compares however it wraps or stores its accents. */
export function comparableLine(text: string): string {
  return text.normalize("NFC").replace(/\s+/g, " ");
}

/** What the phone shows of a message, on one line. */
export function phoneMessageLine(message: { role: string; blocks: readonly MessageBlock[] }) {
  return comparableLine(shownMessageText(message, (text) => phoneText(message.role, text)));
}

/** Markdown as the phone draws it, without link addresses or image descriptions. */
function phoneText(role: string, markdown: string): string {
  if (markdown.length > MAX_QUOTABLE_SOURCE_LENGTH)
    return plainTextFromMarkdown(markdown, { maxSource: markdown.length });
  if (role === "user") return visibleUserText(markdown);
  const mdast = chatParser.parse(markdown);
  keepInlineHtml(mdast as MdastNode);
  shortenBareLinks(mdast as MdastNode);
  return toText(toHast(mdast));
}

// A human message can be selected from the formatted bubble or from Show original.
export function visibleUserText(source: string): string {
  return (userMarkdown(source) ?? plainTextLinkParts(source))
    .map((part) => (part.type === "link" ? linkLabel(part.value, part.href) : part.value))
    .join("");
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
 * Resolve an untrusted selected-text hint to an authoritative parent excerpt.
 * Only persisted text blocks are quotable; the format must match their renderer.
 * Punctuation and case stay significant.
 */
export function deriveMessageQuote(
  blocks: MessageBlock[],
  quoteHint: string,
  format: "markdown" | "plain-text",
): string | undefined {
  const hint = normalizeWithOffsets(truncateReplyQuote(quoteHint.trim())).text;
  if (!hint) return undefined;

  for (const block of quotableTextBlocks(blocks)) {
    // A selection holds the label the apps draw for a bare URL; the address itself still counts.
    const forms =
      format === "markdown"
        ? [visibleTextFromMarkdown(block.text, true), visibleTextFromMarkdown(block.text)]
        : [block.text, visibleUserText(block.text)];
    for (const form of new Set(forms)) {
      const visible = form.normalize("NFC");
      const canonical = normalizeWithOffsets(visible);
      const match = canonical.text.indexOf(hint);
      if (match < 0) continue;

      const start = canonical.starts[match];
      const end = canonical.ends[match + hint.length - 1];
      if (start === undefined || end === undefined) continue;
      // The cleaned slice can exceed the cap when the hint collapsed whitespace
      // runs; cap rather than drop, matching capture-time truncation.
      return truncateReplyQuote(cleanVisibleExcerpt(visible.slice(start, end)));
    }
  }
  return undefined;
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
    const source = replyBlockText(visibleTranscriptBlock(block)).slice(
      0,
      MAX_QUOTABLE_SOURCE_LENGTH,
    );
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
    case "thinking":
      return "";
    case "voice_call":
    case "cloud_agent":
    case "page":
      return block.title;
    case "call_request":
      return block.reason;
    case "phone_call":
      return `Call to ${block.toLabel}`;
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
    case "products":
      return block.items.map((item) => item.title).join(", ");
    case "app":
      return block.server;
    case "point_source":
      return `${block.app}: ${block.label}`;
    case "tool_question":
      return block.question.source;
    case "feedback_receipt":
      return block.description;
    case "trial_upgrade":
      return "Start plan now";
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

/** UI previews keep attachment labels separate from agent-history descriptions. */
export function messageReplyPreview(
  blocks: MessageBlock[],
  role: ReplyPreview["role"],
  botId?: string,
  author?: ReplyPreview["author"],
): ReplyPreview {
  // A delivery's prompt and files stay hidden, even from a reply to it.
  if (isDeliveryMessage(blocks)) return { role, botId, ...(author ? { author } : {}), text: "" };
  const attachment = replyAttachment(blocks);
  const caption = messageReplyExcerpt(
    blocks.filter((block) => block.kind !== "image" && block.kind !== "file"),
    role,
  );
  const text = caption || (attachment?.kind === "file" ? attachment.name : "");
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
