import { BOT_AVATAR_VALUE_MAX_LENGTH } from "@rakazo/contracts";
import * as z from "zod";

// A fresh local scope for each signed-in account and Space. Never a credential.
const id = z.string().min(1).max(256);
const seq = z.number().int().nonnegative();
const target = { session: id, botId: id };
const thread = { ...target, threadId: id };
export const anchor = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
  iconSlotWidth: z.number().positive().optional(),
});
export type MenuAnchor = z.infer<typeof anchor>;
export const miniBotLimit = 200;
export const miniSnippetLength = 160;
export const miniImageMaxBytes = 4 * 1024 * 1024;
export const miniImageMaxCount = 10;
export const miniTranscriptBytes = 1024 * 1024;
export const miniTranscriptRows = 200;
const bot = z.object({
  id,
  threadId: id,
  name: z.string().min(1).max(160),
  updatedAt: z.string().max(64).optional(),
  unread: z.boolean(),
  preview: z.string().max(miniSnippetLength).optional(),
  icon: z.string().max(BOT_AVATAR_VALUE_MAX_LENGTH).optional(),
  reuseIcon: z.literal(true).optional(),
  photo: z.literal(true).optional(),
  logo: z.boolean().optional(),
});
const request = z.object({
  /** The approval or message it answers, so a tap only counts for what was on screen. */
  id,
  title: z.string().max(miniTranscriptBytes),
  detail: z.string().max(miniTranscriptBytes).optional(),
  code: z.literal(true).optional(),
  approval: z.literal(true).optional(),
  multiple: z.literal(true).optional(),
  options: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
  outcome: z
    .object({ text: z.string().max(miniTranscriptBytes), accepted: z.boolean() })
    .optional(),
});
export type MiniRequest = z.infer<typeof request>;
const message = z.object({
  id,
  seq: seq.optional(),
  text: z.string().max(miniTranscriptBytes),
  outgoing: z.boolean(),
  images: z.array(id).max(miniImageMaxCount).optional(),
  overflow: z.literal(true).optional(),
  request: request.optional(),
});
const image = { type: z.literal("image"), ...thread, messageId: id, artifactId: id };
const label = z.string().min(1).max(512);
const labels = z.object({
  expand: label,
  empty: label,
  reply: label,
  send: label,
  loading: label,
  older: label,
  open: label,
  retry: label,
  unread: label,
  typing: label,
  more: label,
});

const transcript = {
  ...thread,
  separateNotice: z.literal(true).optional(),
  messages: z.array(message).max(miniTranscriptRows),
  running: z.boolean(),
};

export const miniChatUpdate = z.discriminatedUnion("type", [
  z.object({ type: z.literal("toggle"), session: id, anchor }),
  z.object({ type: z.literal("restored"), session: id, nonce: id }),
  z.object({
    ...image,
    data: z
      .string()
      .max(Math.ceil(miniImageMaxBytes / 3) * 4 + 24)
      .optional(),
  }),
  z.object({
    type: z.literal("roster"),
    session: id,
    bots: z.array(bot).max(miniBotLimit),
    labels,
  }),
  z.object({
    type: z.literal("thread"),
    ...transcript,
    retained: z.number().int().positive().max(miniTranscriptRows).optional(),
    canSend: z.boolean(),
    displayedSeq: seq.nullable(),
    hasMore: z.boolean(),
  }),
  z.object({
    type: z.literal("preview"),
    ...transcript,
    canSend: z.literal(false),
    displayedSeq: z.null(),
    hasMore: z.literal(false),
  }),
  z.object({ type: z.literal("sent"), ...target, nonce: id.max(200), seq }),
  z.object({
    type: z.literal("error"),
    ...target,
    message: z.string().min(1).max(1024),
    nonce: id.max(200).optional(),
    older: z.literal(true).optional(),
    requestId: id.optional(),
  }),
  z.object({
    type: z.literal("alert"),
    sound: z.boolean(),
    ...thread,
    text: z.string().min(1).max(1024),
    anchor,
  }),
]);

export const miniChatAction = z.discriminatedUnion("type", [
  z.object(image),
  z.object({ type: z.literal("tray"), session: id, covered: z.boolean(), nonce: id.optional() }),
  z.object({ type: z.literal("select"), ...thread }),
  z.object({ type: z.literal("close"), session: id }),
  z.object({
    type: z.literal("send"),
    ...thread,
    text: z.string().trim().min(1).max(32000),
    nonce: id.max(200),
  }),
  z.object({
    type: z.literal("answer"),
    ...thread,
    requestId: id,
    optionIds: z.array(z.string()).min(1),
  }),
  z.object({ type: z.literal("older"), ...thread }),
  z.object({ type: z.literal("read"), ...thread, displayedSeq: seq }),
  z.object({ type: z.literal("open"), ...thread }),
]);

export type MiniChatUpdate = z.infer<typeof miniChatUpdate>;
export type MiniChatAction = z.infer<typeof miniChatAction>;
