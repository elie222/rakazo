import {
  ARTIFACT_NAME_MAX_LENGTH,
  BOT_AVATAR_VALUE_MAX_LENGTH,
  LEGACY_RPC_ATTACHMENT_MAX_BYTES,
} from "@rakazo/contracts";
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
export const miniAttachmentMaxCount = 10;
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
const message = z.object({
  id,
  seq: seq.optional(),
  text: z.string().max(miniTranscriptBytes),
  outgoing: z.boolean(),
  images: z.array(id).max(miniAttachmentMaxCount).optional(),
  files: z.array(z.string().max(ARTIFACT_NAME_MAX_LENGTH)).max(miniAttachmentMaxCount).optional(),
  overflow: z.literal(true).optional(),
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
  attach: label,
  remove: label,
  sendAsFile: label,
  // The panel fills in the file names.
  skipped: label,
  tooLarge: label,
  tooMany: label,
});
const attachments = z.object({
  types: z.record(z.string(), z.string()),
  maxBytes: z.number().int().positive(),
  maxCount: z.number().int().positive(),
  imageEdge: z.number().int().positive(),
  imageQuality: z.number().positive().max(1),
});
export type MiniAttachments = z.infer<typeof attachments>;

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
    attachments,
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
  z.object({ type: z.literal("uploaded"), ...target, nonce: id.max(200), artifactId: id }),
  z.object({
    type: z.literal("error"),
    ...target,
    message: z.string().min(1).max(1024),
    nonce: id.max(200).optional(),
    older: z.literal(true).optional(),
    imageRefused: z.literal(true).optional(),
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
  // A send names the attachments that came before it.
  z.object({
    type: z.literal("attach"),
    ...thread,
    nonce: id.max(200),
    name: z.string().min(1).max(ARTIFACT_NAME_MAX_LENGTH),
    data: z
      .string()
      .min(1)
      .max(Math.ceil(LEGACY_RPC_ATTACHMENT_MAX_BYTES / 3) * 4),
  }),
  z.object({
    type: z.literal("send"),
    ...thread,
    text: z.string().trim().max(32000),
    nonce: id.max(200),
    files: z.array(id.max(200)).max(miniAttachmentMaxCount).optional(),
    asFile: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("older"), ...thread }),
  z.object({ type: z.literal("read"), ...thread, displayedSeq: seq }),
  z.object({ type: z.literal("open"), ...thread }),
]);

export type MiniChatUpdate = z.infer<typeof miniChatUpdate>;
export type MiniChatAction = z.infer<typeof miniChatAction>;
