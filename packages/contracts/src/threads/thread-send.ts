import * as z from "zod";
import { Id } from "../ids.js";
import { NativeCalendarDeviceKey } from "../personal-calendar/personal-calendar.js";
import { ATTACHMENT_COUNT_CEILING } from "./attachments.js";
import {
  messageTextFits,
  REPLY_QUOTE_MAX_LENGTH,
  THREAD_MESSAGE_TEXT_MAX_LENGTH,
} from "./thread.js";
import { MAX_REPLY_QUOTES, REPLY_QUOTE_COMMENT_MAX_LENGTH } from "./thread-message.js";

/** A passage a send quotes: the picked text, which the server checks against its message. */
const ReplyQuoteInputSchema = z.object({
  messageId: Id,
  text: z.string().trim().min(1).max(REPLY_QUOTE_MAX_LENGTH),
  comment: z.string().trim().max(REPLY_QUOTE_COMMENT_MAX_LENGTH).optional(),
});
export type ReplyQuoteInput = z.infer<typeof ReplyQuoteInputSchema>;

/** The code of a send refused because the bot switched between shared and private chats. */
export const CHAT_MOVED_ERROR_CODE = "CHAT_MOVED";

export const threadTarget = z
  .object({
    botId: Id.optional(),
    groupId: Id.optional(),
  })
  .superRefine((input, ctx) => {
    const hasBot = Boolean(input.botId);
    const hasGroup = Boolean(input.groupId);
    if (hasBot === hasGroup) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of botId or groupId",
        path: ["botId"],
      });
    }
  });

const structuredMentionTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bot"), id: Id }),
  z.object({ kind: z.literal("group"), id: Id }),
  z.object({ kind: z.literal("routine"), id: Id }),
  z.object({ kind: z.literal("connector"), id: Id }),
]);

const threadSendFields = threadTarget.safeExtend({
  imageHandling: z.enum(["confirm", "file"]).optional(),
  text: z.string().max(THREAD_MESSAGE_TEXT_MAX_LENGTH).optional(),
  artifactIds: z.array(Id).max(ATTACHMENT_COUNT_CEILING).optional(),
  /** Bare bot ids (legacy) or typed mention chips from the composer. */
  mentions: z
    .array(z.union([Id, structuredMentionTarget]))
    .max(64)
    .optional(),
  replyToMessageId: Id.optional(),
  replyQuote: z.string().trim().min(1).max(REPLY_QUOTE_MAX_LENGTH).optional(),
  /** Passages picked from messages in this chat, in order, each with an optional comment. */
  replyQuotes: z.array(ReplyQuoteInputSchema).min(1).max(MAX_REPLY_QUOTES).optional(),
  nativeCalendarDeviceKey: NativeCalendarDeviceKey.optional(),
  /** Sent from the open page: a reply to its card that quotes nothing. */
  fromPage: z.literal(true).optional(),
  clientNonce: z.string().min(1).max(200).optional(),
  /** The chat the client shows; the send is refused when the bot's chat for this person moved. */
  expectedThreadId: Id.optional(),
  /** The account that wrote the message; the send is refused when the session is another's. */
  expectedUserId: Id.optional(),
  /**
   * A reply in a helper's task thread, to its card: it goes to that card's bot alone, answers the
   * helper's open question, and is refused once the card or its bot has left the chat.
   */
  taskReply: z.literal(true).optional(),
});

/** A send carries something: its own words, an attachment, or a quote it picked. */
export function sendHasContent(input: {
  text?: string;
  artifactIds?: readonly string[];
  replyQuotes?: readonly unknown[];
}): boolean {
  return Boolean(input.text?.trim() || input.artifactIds?.length || input.replyQuotes?.length);
}

export const threadSendInput = threadSendFields.superRefine((input, ctx) => {
  if (!sendHasContent(input)) {
    ctx.addIssue({
      code: "custom",
      message: "Provide text, at least one attachment, or a quote",
      path: ["text"],
    });
  }
  if (input.replyQuotes && (input.replyToMessageId || input.replyQuote || input.fromPage)) {
    ctx.addIssue({
      code: "custom",
      message: "replyQuotes replaces replyToMessageId and replyQuote",
      path: ["replyQuotes"],
    });
  }
  // Comments are saved ahead of the text, so together they keep to the message limit.
  if (
    input.replyQuotes &&
    !messageTextFits(
      [...input.replyQuotes.map((quote) => quote.comment), input.text?.trim()]
        .filter(Boolean)
        .join("\n\n"),
    )
  ) {
    ctx.addIssue({
      code: "custom",
      message: "The message and its quote comments are too long",
      path: ["text"],
    });
  }
  if (input.taskReply && (!input.replyToMessageId || input.replyQuotes)) {
    ctx.addIssue({
      code: "custom",
      message: "taskReply requires replyToMessageId and no replyQuotes",
      path: ["taskReply"],
    });
  }
  if (input.replyQuote && !input.replyToMessageId) {
    ctx.addIssue({
      code: "custom",
      message: "replyQuote requires replyToMessageId",
      path: ["replyQuote"],
    });
  }
});

export const threadSendOutput = z.object({
  taskId: Id,
  runId: Id,
  seq: z.number().int(),
  runIds: z.array(Id).optional(),
});

/** Without text or attachments, only the routines run and no message is saved. */
export const threadSendWithRoutinesInput = threadSendFields.safeExtend({
  clientNonce: z.string().min(1).max(200),
  routineIds: z.array(Id).min(1).max(64),
});
