import * as z from "zod";
import { Id } from "../ids.js";
import { NativeCalendarDeviceKey } from "../personal-calendar/personal-calendar.js";
import { ATTACHMENT_COUNT_CEILING } from "./attachments.js";
import { REPLY_QUOTE_MAX_LENGTH, THREAD_MESSAGE_TEXT_MAX_LENGTH } from "./thread.js";
import { MAX_REPLY_QUOTES, REPLY_QUOTE_COMMENT_MAX_LENGTH } from "./thread-message.js";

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
  replyQuoteComment: z.string().trim().max(REPLY_QUOTE_COMMENT_MAX_LENGTH).optional(),
  /** Further excerpts, each checked against its own message, after the one in `replyQuote`. */
  extraReplyQuotes: z
    .array(
      z.object({
        messageId: Id,
        text: z.string().trim().min(1).max(REPLY_QUOTE_MAX_LENGTH),
        comment: z.string().trim().max(REPLY_QUOTE_COMMENT_MAX_LENGTH).optional(),
      }),
    )
    .max(MAX_REPLY_QUOTES - 1)
    .optional(),
  nativeCalendarDeviceKey: NativeCalendarDeviceKey.optional(),
  /** Sent from the open page: a reply to its card that quotes nothing. */
  fromPage: z.literal(true).optional(),
  clientNonce: z.string().min(1).max(200).optional(),
});

/** A send carries something: its own words, an attachment, or a quote it picked. */
export function sendHasContent(input: {
  text?: string;
  artifactIds?: readonly string[];
  replyQuote?: string;
}): boolean {
  return Boolean(input.text?.trim() || input.artifactIds?.length || input.replyQuote?.trim());
}

export const threadSendInput = threadSendFields.superRefine((input, ctx) => {
  if (!sendHasContent(input)) {
    ctx.addIssue({
      code: "custom",
      message: "Provide text, at least one attachment, or a quote",
      path: ["text"],
    });
  }
  if (input.replyQuote && !input.replyToMessageId) {
    ctx.addIssue({
      code: "custom",
      message: "replyQuote requires replyToMessageId",
      path: ["replyQuote"],
    });
  }
  if (input.extraReplyQuotes?.length && (!input.replyQuote || input.fromPage)) {
    ctx.addIssue({
      code: "custom",
      message: "extraReplyQuotes follows a replyQuote and cannot come from a page",
      path: ["extraReplyQuotes"],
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
