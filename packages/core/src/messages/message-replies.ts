import type { MessageAuthor, MessageBlock, ReplyPreview, ReplyQuote } from "@rakazo/contracts";
import {
  MessageAuthorSchema,
  peerReceiptMarksUnread,
  ReplyPreviewSchema,
  ReplyQuotesSchema,
} from "@rakazo/contracts";
import { isQuestionAskBlock } from "../asks/ask-kind.js";
import { displayName } from "../bots/display-name.js";
import type { ThreadItem, VoiceChatMessage } from "../calls/voice-chat-groups.js";
import { plainTextFromMarkdown } from "./markdown-plain.js";
import { messageReaction } from "./message-reactions.js";
import { isDeliveryMessage, isPeerReceiptBlocks } from "./message-visibility.js";

/** Bound the source considered when deriving a reply excerpt. */
export const MAX_QUOTABLE_SOURCE_LENGTH = 100_000;

/** Text the server can check against a quoted selection, limited before parsing Markdown. */
export function quotableTextBlocks(
  blocks: readonly MessageBlock[],
): Extract<MessageBlock, { kind: "text" }>[] {
  if (isDeliveryMessage(blocks)) return [];
  const text: Extract<MessageBlock, { kind: "text" }>[] = [];
  let length = 0;
  for (const block of blocks) {
    if (block.kind !== "text") continue;
    length += block.text.length;
    if (length > MAX_QUOTABLE_SOURCE_LENGTH) return [];
    text.push(block);
  }
  return text;
}

const REPLY_LINE_BREAK = /\r\n?|\n/u;

/** The first nonblank reply line, capped without splitting a surrogate pair. */
export function compactReplyExcerpt(text: string): string {
  const first = text
    .split(REPLY_LINE_BREAK)
    .map((line) => line.trim())
    .find(Boolean);
  const excerpt = (first ?? "").slice(0, 280);
  return /[\uD800-\uDBFF]$/u.test(excerpt) ? excerpt.slice(0, -1) : excerpt;
}

type ReplyMetadata = {
  replyToMessageId?: string;
  replyQuote?: string;
  replyQuotes?: ReplyQuote[];
  replyPreview?: ReplyPreview | null;
};

/** Updates may omit reply metadata; retain it until an authoritative value arrives. */
export function replyMetadata(
  payload: Record<string, unknown>,
  previous?: ReplyMetadata,
): ReplyMetadata {
  const preview = ReplyPreviewSchema.nullable().safeParse(payload.replyPreview);
  const quotes = ReplyQuotesSchema.safeParse(payload.replyQuotes);
  return {
    replyToMessageId:
      typeof payload.replyToMessageId === "string"
        ? payload.replyToMessageId
        : previous?.replyToMessageId,
    replyQuote: typeof payload.replyQuote === "string" ? payload.replyQuote : previous?.replyQuote,
    replyQuotes: quotes.success ? quotes.data : previous?.replyQuotes,
    replyPreview: preview.success ? preview.data : previous?.replyPreview,
  };
}

const COMMENT_SEPARATOR = "\n\n";

/**
 * The text a reply saves: its quotes' comments, in order, ahead of its own words. Older clients
 * and search read the comments there; newer clients show each under its quote instead.
 */
export function replyTextWithComments(
  comments: ReadonlyArray<string | undefined>,
  text: string | undefined,
): string {
  return [...comments, text?.trim()].filter(Boolean).join(COMMENT_SEPARATOR);
}

/** A reply's text without the quote comments `replyTextWithComments` put ahead of it. */
export function textWithoutQuoteComments(
  text: string,
  quotes: readonly ReplyQuote[] | undefined,
): string {
  const comments = quotes?.flatMap((quote) => (quote.comment ? [quote.comment] : [])) ?? [];
  if (!comments.length) return text;
  const prefix = comments.join(COMMENT_SEPARATOR);
  if (text === prefix) return "";
  return text.startsWith(prefix + COMMENT_SEPARATOR)
    ? text.slice(prefix.length + COMMENT_SEPARATOR.length)
    : text;
}

/** A reply's blocks without the quote comments `replyTextWithComments` put in its first text. */
export function blocksWithoutQuoteComments<T extends MessageBlock>(
  blocks: T[],
  quotes: readonly ReplyQuote[] | undefined,
): T[] {
  const first = blocks[0];
  if (first?.kind !== "text") return blocks;
  const text = textWithoutQuoteComments(first.text, quotes);
  if (text === first.text) return blocks;
  return text ? [{ ...first, text }, ...blocks.slice(1)] : blocks.slice(1);
}

/** The author a live message event carries; updates omit it, so keep the known one. */
export function payloadAuthor(
  payload: Record<string, unknown>,
  previous?: { author?: MessageAuthor },
): { author?: MessageAuthor } {
  const parsed = MessageAuthorSchema.safeParse(payload.author);
  const author = parsed.success ? parsed.data : previous?.author;
  return author ? { author } : {};
}

/** Someone else in a shared space; my own messages and unknown senders stay unnamed. */
export function otherAuthor(
  author: MessageAuthor | undefined,
  meId: string | undefined,
): MessageAuthor | undefined {
  return author && meId && author.id !== meId ? author : undefined;
}

/** Only your own messages sit on the sending side; everyone else's arrive like a bot's. */
export function isOwnMessage(
  message: { role: string; author?: MessageAuthor },
  meId: string | undefined,
): boolean {
  return message.role === "user" && !otherAuthor(message.author, meId);
}

type SenderMessage = VoiceChatMessage & { author?: MessageAuthor; botId?: string };

/** Later messages in a visible sender group do not need another sender header. */
export function continuedSenderMessageIds(
  items: readonly ThreadItem<SenderMessage>[],
  separatorIds: ReadonlySet<string>,
  unreadDividerId: string | null,
  canShowSender?: (message: SenderMessage) => boolean,
): Set<string> {
  const continued = new Set<string>();
  let previousRole: string | undefined;
  let previousSender: string | undefined;
  for (const item of items) {
    if (
      item.kind === "voiceChat" ||
      isPeerReceiptBlocks(item.message.blocks) ||
      canShowSender?.(item.message) === false
    ) {
      previousSender = undefined;
      continue;
    }
    const { id, role, botId, author } = item.message;
    const sender = role === "bot" ? botId : role === "user" ? author?.id : undefined;
    if (
      sender &&
      sender === previousSender &&
      role === previousRole &&
      !separatorIds.has(id) &&
      id !== unreadDividerId
    ) {
      continued.add(id);
    }
    previousRole = role;
    previousSender = sender;
  }
  return continued;
}

/**
 * A message that leaves the chat unread for this viewer until they read it: a bot's, or one
 * someone else in the space wrote, or a peer receipt marked unread on delivery. Their own
 * never does. Takes a stored message or a live event's payload.
 */
export function messageUnreadFor(
  message: { role?: unknown; author?: unknown; blocks?: unknown },
  meId: string | undefined,
) {
  if (message.role === "bot") return true;
  if (message.role !== "user") return false;
  const { author } = payloadAuthor(message);
  if (author) return Boolean(otherAuthor(author, meId));
  return peerReceiptMarksUnread(message.blocks);
}

/**
 * Whether a person's message alerts the rest of the space, by push or on the desktop: typed
 * text does; a spoken call turn, a reaction or a file sent alone does not.
 */
export function memberMessageAlerts(message: {
  callId?: unknown;
  blocks?: unknown;
  replyToMessageId?: unknown;
}): boolean {
  const blocks = (Array.isArray(message.blocks) ? message.blocks : []) as MessageBlock[];
  const replyToMessageId =
    typeof message.replyToMessageId === "string" ? message.replyToMessageId : undefined;
  return (
    typeof message.callId !== "string" &&
    !messageReaction({ role: "user", blocks, replyToMessageId }) &&
    blocks.some(
      (block) =>
        block &&
        typeof block === "object" &&
        "text" in block &&
        typeof block.text === "string" &&
        block.text.trim() !== "",
    )
  );
}

export function replyLineText(quote?: string, preview?: string, fallback?: string): string {
  return quote
    ? quote.replace(/\s+/gu, " ")
    : (preview || fallback || "").split(REPLY_LINE_BREAK, 1)[0] || "";
}

/** Pick only metadata from validated parent blocks, preferring a photo over a file. */
export function replyAttachment(blocks: MessageBlock[]): ReplyPreview["attachment"] {
  const block =
    blocks.find((block) => block.kind === "image") ?? blocks.find((block) => block.kind === "file");
  if (!block || (block.kind !== "image" && block.kind !== "file")) return undefined;
  return {
    kind: block.kind,
    artifactId: block.artifactId,
    mimeType: block.mimeType,
    name: block.name,
  };
}

export function replyLabel(
  quote: string | null | undefined,
  text: string | undefined,
  attachment: ReplyPreview["attachment"],
  labels: { photo: string; attachment: string },
): string {
  // Older sends persisted the image filename/agent placeholder as a quote.
  const legacyImageQuote =
    attachment?.kind === "image" &&
    !text &&
    (quote === attachment.name || quote === `[image: ${attachment.name}]`);
  return replyLineText(
    legacyImageQuote ? undefined : (quote ?? undefined),
    text,
    attachment?.kind === "image" ? labels.photo : attachment?.name || labels.attachment,
  );
}

/**
 * Who wrote a message relayed from an outside channel. Those arrive as user messages, so a reply
 * to one names its sender rather than "You".
 */
export function channelMessageSender(blocks: MessageBlock[]): string | undefined {
  const block = blocks.find((candidate) => candidate.kind === "channel_message");
  return block?.kind === "channel_message"
    ? displayName(block.fromLabel, "") || undefined
    : undefined;
}

/**
 * A message's text for a reply line before the server's preview arrives. Channel
 * messages show their text alone, matching the server-owned preview.
 */
export function previewMessageText(
  message: { role: string; blocks: MessageBlock[] },
  labels: { photo: string; attachment: string; message: string },
): string {
  if (isDeliveryMessage(message.blocks)) return labels.message;
  const text = message.blocks
    .map((block) => {
      if (block.kind === "channel_message") return block.text;
      if (block.kind === "text") {
        // Bot text is Markdown; user text is already plain.
        return message.role === "bot" ? plainTextFromMarkdown(block.text) : block.text;
      }
      if (block.kind === "money") return block.lines?.[0];
      return "";
    })
    .filter(Boolean)
    .join(" ")
    .trim();
  if (text) return text;
  for (const block of message.blocks) {
    if (block.kind === "ask" && isQuestionAskBlock(block)) {
      const excerpt = compactReplyExcerpt(block.text.slice(0, MAX_QUOTABLE_SOURCE_LENGTH));
      if (excerpt) return excerpt;
    }
  }
  const attachment = replyAttachment(message.blocks);
  if (attachment)
    return attachment.kind === "image" ? labels.photo : attachment.name || labels.attachment;
  return labels.message;
}

/**
 * Who wrote a message, as a reply names them: someone else in the space by name, a relayed channel
 * message by its sender when its blocks are given, else the viewer; a bot by `botName`.
 */
export function messageAuthorName(
  message: { role?: string; botId?: string; author?: MessageAuthor; blocks?: MessageBlock[] },
  viewerId: string | undefined,
  botName: (botId: string | undefined) => string | undefined,
  labels: { you: string; bot: string },
): string {
  if (message.role !== "user") return botName(message.botId) ?? labels.bot;
  return (
    otherAuthor(message.author, viewerId)?.name ??
    (message.blocks ? channelMessageSender(message.blocks) : undefined) ??
    labels.you
  );
}

/** The text of the line over a reply: what it quotes, else what the server or the parent says. */
export function replyLineLabel(
  message: { replyQuote?: string | null; replyPreview?: ReplyPreview | null },
  fallbackText: string | undefined,
  labels: { photo: string; attachment: string },
): string {
  const attachment = message.replyPreview?.attachment;
  return replyLabel(
    message.replyQuote,
    message.replyPreview?.text || (attachment ? undefined : fallbackText),
    attachment,
    labels,
  );
}

/** A message sent from an open page replies to the page's card but shows no quote of it. */
export function isPageOriginReply(message: {
  replyQuote?: string | null;
  replyPreview?: ReplyPreview | null;
}): boolean {
  return message.replyPreview?.page === true && !message.replyQuote;
}
