import * as z from "zod";
import { Id } from "../ids.js";
import { MessageBlock, MessageRole } from "./message-blocks.js";

/** Cap on the optional comment attached to a single reply quote. */
export const REPLY_QUOTE_COMMENT_MAX_LENGTH = 500;
/** How many excerpts one reply may quote. */
export const MAX_REPLY_QUOTES = 100;

/** A quote comment as saved and shown: trimmed, capped without splitting a pair, none when blank. */
export function cleanQuoteComment(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const capped = value.trim().slice(0, REPLY_QUOTE_COMMENT_MAX_LENGTH);
  const last = capped.charCodeAt(capped.length - 1);
  return (last >= 0xd800 && last <= 0xdbff ? capped.slice(0, -1) : capped).trim() || undefined;
}

/** The person who wrote a user message, when known. */
export const MessageAuthorSchema = z.object({ id: Id, name: z.string() });
export type MessageAuthor = z.infer<typeof MessageAuthorSchema>;

export const ReplyPreviewSchema = z.object({
  role: MessageRole,
  /** The parent is a page card. */
  page: z.literal(true).optional(),
  botId: Id.optional(),
  author: MessageAuthorSchema.optional(),
  text: z.string(),
  attachment: z
    .object({
      kind: z.enum(["image", "file"]),
      artifactId: Id,
      mimeType: z.string(),
      name: z.string(),
    })
    .optional(),
});
export type ReplyPreview = z.infer<typeof ReplyPreviewSchema>;

/**
 * A further excerpt a reply quotes, after the first one in `replyToMessageId` and `replyQuote`.
 * The server saves the parent's role and bot with it, so the excerpt reads on its own after the
 * parent has left the loaded page or been deleted.
 */
export const ExtraReplyQuoteSchema = z.object({
  messageId: Id,
  role: MessageRole,
  botId: Id.optional(),
  text: z.string().min(1),
  comment: z.string().optional(),
});
export type ExtraReplyQuote = z.infer<typeof ExtraReplyQuoteSchema>;
export const ExtraReplyQuotesSchema = z.array(ExtraReplyQuoteSchema);

export const ThreadMessageSchema = z.object({
  id: Id,
  threadId: Id,
  seq: z.number().int().nonnegative(),
  role: MessageRole,
  blocks: z.array(MessageBlock),
  botId: Id.optional(),
  author: MessageAuthorSchema.optional(),
  replyToMessageId: Id.optional(),
  replyQuote: z.string().optional(),
  replyQuoteComment: z.string().optional(),
  extraReplyQuotes: ExtraReplyQuotesSchema.optional(),
  replyPreview: ReplyPreviewSchema.nullable().optional(),
  runId: Id.optional(),
  /** Set when the message was sent from a live voice call; groups one call's transcript. */
  callId: z.string().optional(),
  createdAt: z.string(),
});
export type ThreadMessage = z.infer<typeof ThreadMessageSchema>;

export function canReactToThreadMessage(message: Pick<ThreadMessage, "id" | "blocks">): boolean {
  return (
    !message.id.startsWith("progress:") &&
    !message.id.startsWith("subagent:") &&
    !message.blocks.some((block) => block.kind === "channel_message")
  );
}
