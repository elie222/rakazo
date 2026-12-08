import * as z from "zod";
import { BotEmailRecipientSchema } from "../bots/bot-email.js";
import { Id } from "../ids.js";

export const MAIL_FOLDERS = ["inbox", "needs_approval", "unread", "sent", "archived"] as const;
const MailFolderSchema = z.enum(MAIL_FOLDERS);
export type MailFolderView = z.infer<typeof MailFolderSchema>;

const MailProviderKindSchema = z.enum(["bot", "gmail", "outlook"]);

export const MailMailboxSchema = z.object({
  id: Id,
  provider: MailProviderKindSchema,
  address: z.string(),
  displayName: z.string(),
  botId: Id.optional(),
  botColor: z.string().optional(),
  botAvatarSet: z.string().optional(),
  unreadCount: z.number().int().nonnegative(),
});
export type MailMailboxDto = z.infer<typeof MailMailboxSchema>;

export const MailLabelSchema = z.object({
  id: Id,
  mailboxId: Id,
  name: z.string(),
  color: z.string().nullable(),
  createdAt: z.string(),
});
export type MailLabelDto = z.infer<typeof MailLabelSchema>;

const MailAttachmentSchema = z.object({
  name: z.string(),
  artifactId: Id.optional(),
  mimeType: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
});

const MailMessageSchema = z.object({
  id: Id,
  threadId: Id,
  mailboxId: Id,
  messageId: z.string().nullable(),
  references: z.array(z.string()),
  fromAddress: z.string(),
  fromName: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  text: z.string(),
  sent: z.boolean(),
  verified: z.boolean(),
  readAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
  receivedAt: z.string(),
  attachments: z.array(MailAttachmentSchema),
  labelIds: z.array(Id),
});

const MailThreadSummarySchema = z.object({
  id: Id,
  mailboxId: Id,
  subject: z.string(),
  snippet: z.string(),
  fromAddress: z.string(),
  fromName: z.string(),
  participants: z.array(z.string()),
  lastMessageId: Id,
  lastMessageAt: z.string(),
  messageCount: z.number().int().positive(),
  unread: z.boolean(),
  archived: z.boolean(),
  hasSent: z.boolean(),
  hasAttachments: z.boolean(),
  labelIds: z.array(Id),
});
export type MailThreadSummaryDto = z.infer<typeof MailThreadSummarySchema>;

export const MailThreadDetailSchema = z.object({
  id: Id,
  mailboxId: Id,
  subject: z.string(),
  messages: z.array(MailMessageSchema),
  labels: z.array(MailLabelSchema),
});
export type MailThreadDetailDto = z.infer<typeof MailThreadDetailSchema>;

const MailApprovalItemSchema = z.object({
  effectId: Id,
  runId: Id,
  threadId: Id,
  messageId: Id.nullable(),
  mailboxId: Id,
  botName: z.string(),
  botColor: z.string().optional(),
  botAvatarSet: z.string().optional(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  text: z.string(),
  inReplyToMessageId: z.string().optional(),
  createdAt: z.string(),
});
export type MailApprovalItemDto = z.infer<typeof MailApprovalItemSchema>;

export const ListMailThreadsInput = z.object({
  mailboxId: Id.optional(),
  folder: MailFolderSchema.default("inbox"),
  labelId: Id.optional(),
  search: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type ListMailThreadsInput = z.infer<typeof ListMailThreadsInput>;

export const ListMailThreadsOutput = z.object({
  threads: z.array(MailThreadSummarySchema),
  approvals: z.array(MailApprovalItemSchema),
});
export type ListMailThreadsOutput = z.infer<typeof ListMailThreadsOutput>;

export const GetMailThreadInput = z.object({
  mailboxId: Id,
  threadId: Id,
});
export type GetMailThreadInput = z.infer<typeof GetMailThreadInput>;

export const SetMailThreadStateInput = z
  .object({
    mailboxId: Id,
    threadId: Id,
    throughMessageId: Id.optional(),
    read: z.boolean().optional(),
    archived: z.boolean().optional(),
  })
  .refine((value) => value.read !== undefined || value.archived !== undefined, {
    message: "Specify read or archived",
  });
export type SetMailThreadStateInput = z.infer<typeof SetMailThreadStateInput>;

export const SendMailInput = z.object({
  mailboxId: Id,
  to: z.array(BotEmailRecipientSchema).min(1).max(10),
  cc: z.array(BotEmailRecipientSchema).max(10).optional(),
  subject: z.string().trim().max(500).optional(),
  text: z.string().trim().min(1).max(20_000),
  inReplyToMessageId: Id.optional(),
});
export type SendMailInput = z.infer<typeof SendMailInput>;

export const SendMailOutput = z.object({
  id: Id,
  threadId: Id,
  messageId: z.string().nullable(),
  from: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
});
export type SendMailOutput = z.infer<typeof SendMailOutput>;

export const CreateMailLabelInput = z.object({
  mailboxId: Id,
  name: z.string().trim().min(1).max(60),
  color: z.string().trim().max(32).nullable().optional(),
});
export type CreateMailLabelInput = z.infer<typeof CreateMailLabelInput>;

export const DeleteMailLabelInput = z.object({
  mailboxId: Id,
  labelId: Id,
});
export type DeleteMailLabelInput = z.infer<typeof DeleteMailLabelInput>;

export const SetMailThreadLabelsInput = z.object({
  mailboxId: Id,
  threadId: Id,
  labelIds: z.array(Id).max(50),
});
export type SetMailThreadLabelsInput = z.infer<typeof SetMailThreadLabelsInput>;

export const RespondMailApprovalInput = z.object({
  runId: Id,
  threadId: Id,
  messageId: Id,
  decision: z.enum(["allow", "deny"]),
});
export type RespondMailApprovalInput = z.infer<typeof RespondMailApprovalInput>;
