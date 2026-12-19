import * as z from "zod";
import { Id } from "../ids.js";

/** The person or bot that wrote one message in a bot's chat. */
const PublicChatMessageSenderSchema = z.object({
  type: z.enum(["person", "bot"]),
  id: Id.optional(),
  name: z.string().optional(),
  /** True when a person message was written by the key's person. */
  self: z.boolean().optional(),
});

/** A file or image in a message; API keys currently get metadata, not the bytes. */
const PublicChatAttachmentSchema = z.object({
  id: Id,
  name: z.string(),
  content_type: z.string(),
  size: z.number().int().nonnegative().optional(),
});

const PublicChatMessageSchema = z.object({
  id: Id,
  object: z.literal("message"),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  created_at: z.string(),
  /** The public task whose turn wrote this message, when one did. */
  task_id: Id.nullable(),
  sender: PublicChatMessageSenderSchema,
  attachments: z.array(PublicChatAttachmentSchema),
});
export type PublicChatMessage = z.infer<typeof PublicChatMessageSchema>;

/** One page of a bot's conversation, oldest message first. */
export const PublicChatMessageListSchema = z.object({
  object: z.literal("list"),
  data: z.array(PublicChatMessageSchema),
  has_more: z.boolean(),
  /** The cursor for the next page in the requested direction, or null at the end. */
  next_cursor: z.string().nullable(),
  /** A change cursor for the newest event in this page; use it as `after`, which returns new and updated messages. */
  latest_cursor: z.string().nullable(),
  /**
   * The conversation was cleared or earlier messages were pruned after the cursor: discard local
   * messages, then apply `data`. A pruned reset returns the newest page.
   */
  reset: z.boolean(),
});
export type PublicChatMessageList = z.infer<typeof PublicChatMessageListSchema>;

export const ChatHistoryQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    /** An opaque cursor for the next older page. */
    before: z.string().trim().min(1).optional(),
    /** An opaque cursor for the next newer page. */
    after: z.string().trim().min(1).optional(),
  })
  .refine((value) => !(value.before && value.after), {
    message: "Use before or after, not both",
  });
export type ChatHistoryQuery = z.infer<typeof ChatHistoryQuerySchema>;
