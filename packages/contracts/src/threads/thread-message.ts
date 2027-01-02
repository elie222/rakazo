import * as z from "zod";
import { Id } from "../ids.js";
import { MessageBlock, MessageRole, ProductItemSchema } from "./message-blocks.js";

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

/** How many passages one reply may quote. */
export const MAX_REPLY_QUOTES = 10;
export const REPLY_QUOTE_COMMENT_MAX_LENGTH = 500;

/**
 * A passage a reply quotes and the sender's comment on it. The first one also fills
 * `replyToMessageId` and `replyQuote`, which older clients read; comments also lead the message's
 * text, so older clients and search see them.
 */
export const ReplyQuoteSchema = z.object({
  messageId: Id,
  quote: z.string().min(1),
  comment: z.string().min(1).optional(),
});
export type ReplyQuote = z.infer<typeof ReplyQuoteSchema>;
export const ReplyQuotesSchema = z.array(ReplyQuoteSchema);

export const ThreadMessageSchema = z.object({
  /** Only the sender receives the original send identifier. */
  clientNonce: z.string().optional(),
  id: Id,
  threadId: Id,
  seq: z.number().int().nonnegative(),
  role: MessageRole,
  blocks: z.array(MessageBlock),
  botId: Id.optional(),
  author: MessageAuthorSchema.optional(),
  replyToMessageId: Id.optional(),
  replyQuote: z.string().optional(),
  /** The passages a reply picked; older replies have only `replyQuote`. */
  replyQuotes: ReplyQuotesSchema.optional(),
  replyPreview: ReplyPreviewSchema.nullable().optional(),
  runId: Id.optional(),
  /** True when the message is waiting in `steering_messages` for a later run to pick it up. */
  queued: z.boolean().optional(),
  /** Set when the message was sent from a live voice call; groups one call's transcript. */
  callId: z.string().optional(),
  createdAt: z.string(),
});
export type ThreadMessage = z.infer<typeof ThreadMessageSchema>;

export const PinnedMessageSchema = z.object({
  messageId: Id,
  text: z.string(),
  image: z.literal(true).optional(),
});
export type PinnedMessage = z.infer<typeof PinnedMessageSchema>;

/** A product card item someone added to the chat's cart, named by its card and position. */
export const CartItemSchema = z.object({
  entryId: Id,
  messageId: Id,
  index: z.number().int().nonnegative(),
  item: ProductItemSchema,
});
export type CartItem = z.infer<typeof CartItemSchema>;

export function canReactToThreadMessage(message: Pick<ThreadMessage, "id" | "blocks">): boolean {
  return (
    !message.id.startsWith("progress:") &&
    !message.id.startsWith("subagent:") &&
    !message.blocks.some((block) => block.kind === "channel_message")
  );
}
