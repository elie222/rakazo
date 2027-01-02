type MailProviderKind = "bot" | "gmail" | "outlook";

export type MailFolder = "inbox" | "sent" | "archived" | "unread";

export type MailActor = {
  spaceId: string;
  userId: string;
};

export type MailMailbox = {
  id: string;
  provider: MailProviderKind;
  address: string | null;
  displayName: string;
  botId?: string;
  botColor?: string;
  botAvatarSet?: string;
  unreadCount: number;
};

export type MailLabel = {
  id: string;
  mailboxId: string;
  name: string;
  color: string | null;
  createdAt: string;
};

export type MailAttachment = {
  name: string;
  artifactId?: string;
  mimeType?: string;
  size?: number;
};

export type MailMessage = {
  id: string;
  threadId: string;
  mailboxId: string;
  messageId: string | null;
  references: string[];
  fromAddress: string;
  fromName: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  sent: boolean;
  verified: boolean;
  readAt: string | null;
  archivedAt: string | null;
  receivedAt: string;
  attachments: MailAttachment[];
  labelIds: string[];
};

export type MailThreadSummary = {
  id: string;
  mailboxId: string;
  subject: string;
  snippet: string;
  fromAddress: string;
  fromName: string;
  participants: string[];
  lastMessageId: string;
  lastMessageAt: string;
  messageCount: number;
  unread: boolean;
  archived: boolean;
  hasSent: boolean;
  hasAttachments: boolean;
  labelIds: string[];
};

export type MailThreadDetail = {
  id: string;
  mailboxId: string;
  subject: string;
  messages: MailMessage[];
  labels: MailLabel[];
};

export type MailDraft = {
  mailboxId: string;
  to: string[];
  cc?: string[];
  subject?: string;
  text: string;
  inReplyToMessageId?: string;
  idempotencyKey?: string;
};

export type MailSendResult = {
  id: string;
  threadId: string;
  messageId: string | null;
  from: string;
  to: string[];
  cc: string[];
};

export type MailThreadStateInput = {
  mailboxId: string;
  threadId: string;
  /** Latest message the caller saw; messages arriving after it are left untouched. */
  throughMessageId?: string;
  read?: boolean;
  archived?: boolean;
};

export type MailListThreadsInput = {
  mailboxId?: string;
  folder: MailFolder;
  labelId?: string;
  search?: string;
  limit?: number;
  /** The `nextCursor` of the page before; omitted for the newest page. */
  cursor?: string;
};

export type MailThreadPage = {
  threads: MailThreadSummary[];
  /** Null when there are no older conversations. */
  nextCursor: string | null;
};

/**
 * Provider-neutral mail contract shared by Bot Mail, Gmail, and Outlook.
 * Routes, UI, and tools speak only this interface and never branch on provider.
 */
export interface MailProvider {
  readonly id: MailProviderKind;
  listMailboxes(actor: MailActor): Promise<MailMailbox[]>;
  listThreads(actor: MailActor, input: MailListThreadsInput): Promise<MailThreadPage>;
  getThread(
    actor: MailActor,
    mailboxId: string,
    threadId: string,
  ): Promise<MailThreadDetail | null>;
  setThreadState(
    actor: MailActor,
    input: MailThreadStateInput,
  ): Promise<{ threadId: string; updated: number }>;
  send(actor: MailActor, draft: MailDraft): Promise<MailSendResult>;
  listLabels(actor: MailActor, mailboxId: string): Promise<MailLabel[]>;
  createLabel(
    actor: MailActor,
    input: { mailboxId: string; name: string; color?: string | null },
  ): Promise<MailLabel>;
  deleteLabel(actor: MailActor, input: { mailboxId: string; labelId: string }): Promise<void>;
  setThreadLabels(
    actor: MailActor,
    input: { mailboxId: string; threadId: string; labelIds: string[]; runId?: string },
  ): Promise<MailLabel[]>;
  deleteMessages?(
    actor: MailActor,
    input: { mailboxId: string; messageIds: string[] },
  ): Promise<number>;
}
