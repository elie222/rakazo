import * as z from "zod";
import { Id } from "../ids.js";
import { meetingTranscriptMessage } from "../meetings/meeting-transcript.prompt.js";
import { NativeCalendarDeviceKey } from "../native-device/device-key.js";
import { ATTACHMENT_COUNT_CEILING } from "./attachments.js";
import { MAX_POINT_SOURCES, PointSourceInputSchema } from "./point-sources.js";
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
  z.object({ kind: z.literal("person"), id: Id }),
  z.object({ kind: z.literal("bot"), id: Id }),
  z.object({ kind: z.literal("group"), id: Id }),
  z.object({ kind: z.literal("routine"), id: Id }),
  z.object({ kind: z.literal("connector"), id: Id }),
]);

export const chatTarget = threadTarget
  .safeExtend({ sideThreadId: Id.optional() })
  .superRefine((input, ctx) => {
    if (input.sideThreadId && !input.botId)
      ctx.addIssue({ code: "custom", path: ["sideThreadId"] });
  });

export type MentionTargetInput = string | z.infer<typeof structuredMentionTarget>;

const sendFields = chatTarget.safeExtend({
  imageHandling: z.enum(["confirm", "file"]).optional(),
  text: z.string().max(THREAD_MESSAGE_TEXT_MAX_LENGTH).optional(),
  artifactIds: z.array(Id).max(ATTACHMENT_COUNT_CEILING).optional(),
  /** Bare bot ids (legacy) or typed mention chips from the composer. */
  mentions: z
    .array(z.union([Id, structuredMentionTarget]))
    .max(64)
    .optional(),
  replyToMessageId: Id.optional(),
  /** A direct reply to a working helper must never fall back to an ordinary send. */
  helperReply: z.literal(true).optional(),
  replyQuote: z.string().trim().min(1).max(REPLY_QUOTE_MAX_LENGTH).optional(),
  /** Passages picked from messages in this chat, in order, each with an optional comment. */
  replyQuotes: z.array(ReplyQuoteInputSchema).min(1).max(MAX_REPLY_QUOTES).optional(),
  nativeCalendarDeviceKey: NativeCalendarDeviceKey.optional(),
  /** Sent from the open page: a reply to its card that quotes nothing. */
  fromPage: z.literal(true).optional(),
  pointSources: z.array(PointSourceInputSchema).min(1).max(MAX_POINT_SOURCES).optional(),
  clientNonce: z.string().min(1).max(200).optional(),
  /** The chat the client shows; the send is refused when the bot's chat for this person moved. */
  expectedThreadId: Id.optional(),
  expectedExternalChat: z
    .object({ id: Id, revision: z.int().min(0).max(2_147_483_647) })
    .optional(),
});

const threadSendFields = sendFields.superRefine((input, ctx) => {
  if (!input.pointSources) return;
  if (!input.botId || input.groupId) ctx.addIssue({ code: "custom", path: ["pointSources"] });
  const crops = new Set<string>();
  for (const [index, { role, imageArtifactId: id }] of input.pointSources.entries()) {
    if (id ? !input.artifactIds?.includes(id) || crops.has(id) : role === "region")
      ctx.addIssue({ code: "custom", path: ["pointSources", index, "imageArtifactId"] });
    if (id) crops.add(id);
  }
});

export function sendHasContent(input: {
  text?: string;
  artifactIds?: readonly string[];
  replyQuotes?: readonly unknown[];
  pointSources?: readonly unknown[];
}): boolean {
  return Boolean(
    input.text?.trim() ||
      input.artifactIds?.length ||
      input.replyQuotes?.length ||
      input.pointSources?.length,
  );
}

export const threadSendInput = threadSendFields
  .safeExtend({
    // A space at the boundary between transcript parts belongs to the recording.
    meetingTranscript: z.string().max(THREAD_MESSAGE_TEXT_MAX_LENGTH).regex(/\S/).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.meetingTranscript) {
      if (
        messageTextFits(input.meetingTranscript) &&
        !messageTextFits(meetingTranscriptMessage(input.meetingTranscript))
      )
        ctx.addIssue({
          code: "custom",
          path: ["meetingTranscript"],
          message: "The transcript is too long for one message.",
        });
      if (
        !input.botId ||
        !input.expectedThreadId ||
        sendHasContent(input) ||
        input.mentions?.length ||
        input.replyToMessageId ||
        input.replyQuote ||
        input.fromPage
      )
        ctx.addIssue({
          code: "custom",
          path: ["meetingTranscript"],
          message: "Send a meeting transcript on its own to the original bot chat.",
        });
      return;
    }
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
    if (input.replyQuote && !input.replyToMessageId) {
      ctx.addIssue({
        code: "custom",
        message: "replyQuote requires replyToMessageId",
        path: ["replyQuote"],
      });
    }
  });

export const threadSendOutput = z.object({
  taskId: Id.optional(),
  runId: Id.optional(),
  seq: z.number().int(),
  runIds: z.array(Id).optional(),
});

/** Without text or attachments, only the routines run and no message is saved. */
export const threadSendWithRoutinesInput = threadSendFields.safeExtend({
  clientNonce: z.string().min(1).max(200),
  routineIds: z.array(Id).min(1).max(64),
});
