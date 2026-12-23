import { randomUUID } from "node:crypto";
import type {
  MailActor,
  MailDraft,
  MailListThreadsInput,
  MailProvider,
  MailThreadStateInput,
} from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import type { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { inboundEmailBodyText } from "../../../email/inbound-email-text.js";
import type { ImapDeps } from "./imap-accounts.js";
import { listImapAccounts, loadImapAccount } from "./imap-accounts.js";
import { withImap } from "./imap-connection.js";
import type { ImapFolder } from "./imap-message.js";
import { addresses, imapFolderPath, imapSummary, parseImapMessageId } from "./imap-message.js";
import { smtpTransport } from "./imap-smtp.js";

const MESSAGE_MAX_BYTES = 5 * 1024 * 1024;
const summaryQuery = {
  envelope: true,
  flags: true,
  internalDate: true,
  bodyStructure: true,
} as const;

async function openFolder(client: ImapFlow, folder: ImapFolder, readOnly: boolean) {
  const path = folder === "inbox" ? "INBOX" : imapFolderPath(await client.list(), folder);
  return path ? client.mailboxOpen(path, { readOnly }) : null;
}

async function selectMessage(client: ImapFlow, id: string, readOnly: boolean) {
  const key = parseImapMessageId(id);
  const mailbox = await openFolder(client, key.folder, readOnly);
  if (!mailbox || mailbox.uidValidity !== key.validity)
    throw new ClientError(
      "NOT_FOUND",
      "This message has moved or the mailbox has changed. Refresh Mail.",
    );
  return key;
}

function unsupported(): never {
  throw new ClientError("BAD_REQUEST", "Labels are not supported for external IMAP accounts.");
}

/** Personal accounts are live views of the external server. Nothing is imported into a bot's inbox. */
export class ImapMailProvider implements MailProvider {
  readonly id = "imap" as const;
  constructor(
    private readonly deps: ImapDeps,
    private readonly connect = withImap,
    private readonly load = loadImapAccount,
  ) {}

  async listMailboxes(actor: MailActor) {
    const accounts = await listImapAccounts(this.deps, actor);
    return accounts.map((account) => ({
      id: account.id,
      provider: this.id,
      address: account.address,
      displayName: account.address,
      unreadCount: 0,
      canSend: Boolean(account.smtpHost),
    }));
  }

  async listThreads(actor: MailActor, input: MailListThreadsInput) {
    if (!input.mailboxId) return [];
    if (input.labelId) unsupported();
    const account = await this.load(this.deps, actor, input.mailboxId);
    return this.connect(account, async (client) => {
      const folder = input.folder === "unread" ? "inbox" : input.folder;
      const mailbox = await openFolder(client, folder, true);
      if (!mailbox?.exists) return [];
      const limit = input.limit ?? 50;
      const query = {
        ...(input.folder === "unread" ? { seen: false } : {}),
        ...(input.search?.trim() ? { text: input.search.trim() } : {}),
      };
      const searching = input.folder === "unread" || Boolean(input.search?.trim());
      const ids = searching ? await client.search(query, { uid: true }) : undefined;
      if (searching && (!Array.isArray(ids) || ids.length === 0)) return [];
      const range = ids
        ? [...ids].sort((a, b) => b - a).slice(0, limit)
        : `${Math.max(1, mailbox.exists - limit + 1)}:*`;
      const rows = await client.fetchAll(range, summaryQuery, { uid: Boolean(ids) });
      return rows
        .filter((row) => !row.flags?.has("\\Deleted"))
        .map((row) => imapSummary(account.id, folder, mailbox.uidValidity, row))
        .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
    });
  }

  async getThread(actor: MailActor, mailboxId: string, threadId: string) {
    const account = await this.load(this.deps, actor, mailboxId);
    return this.connect(account, async (client) => {
      const key = await selectMessage(client, threadId, true);
      const row = await client.fetchOne(
        key.uid,
        {
          ...summaryQuery,
          size: true,
          source: { start: 0, maxLength: MESSAGE_MAX_BYTES },
        },
        { uid: true },
      );
      if (!row || row.uid !== key.uid || row.flags?.has("\\Deleted")) return null;
      const summary = imapSummary(mailboxId, key.folder, key.validity, row);
      const { default: PostalMime } = await import("postal-mime");
      const parsed = row.source ? await PostalMime.parse(row.source) : undefined;
      const body = await inboundEmailBodyText(parsed?.text, parsed?.html);
      const truncated = (row.size ?? 0) > MESSAGE_MAX_BYTES;
      return {
        id: threadId,
        mailboxId,
        subject: summary.subject,
        labels: [],
        messages: [
          {
            id: threadId,
            threadId,
            mailboxId,
            messageId: row.envelope?.messageId ?? null,
            references: row.envelope?.inReplyTo ? [row.envelope.inReplyTo] : [],
            fromName: summary.fromName,
            fromAddress: summary.fromAddress,
            to: addresses(row.envelope?.to),
            cc: addresses(row.envelope?.cc),
            subject: summary.subject,
            text: body.text + (truncated ? "\n[Message preview truncated]" : ""),
            sent: summary.hasSent,
            verified: false,
            readAt: summary.unread ? null : summary.lastMessageAt,
            archivedAt: summary.archived ? summary.lastMessageAt : null,
            receivedAt: summary.lastMessageAt,
            attachments: (parsed?.attachments ?? []).map((attachment) => ({
              name: attachment.filename ?? "Attachment",
              mimeType: attachment.mimeType,
              size:
                typeof attachment.content === "string" ? undefined : attachment.content.byteLength,
            })),
            labelIds: [],
          },
        ],
      };
    });
  }

  async setThreadState(actor: MailActor, input: MailThreadStateInput) {
    if (input.throughMessageId && input.throughMessageId !== input.threadId)
      throw new ClientError("BAD_REQUEST", "Message ID does not match.");
    const account = await this.load(this.deps, actor, input.mailboxId);
    return this.connect(account, async (client) => {
      const key = await selectMessage(client, input.threadId, false);
      const row = await client.fetchOne(key.uid, { flags: true }, { uid: true });
      if (!row || row.uid !== key.uid || row.flags?.has("\\Deleted"))
        throw new ClientError("NOT_FOUND", "Message not found.");
      if (input.read !== undefined) {
        const updated = input.read
          ? await client.messageFlagsAdd(key.uid, ["\\Seen"], { uid: true })
          : await client.messageFlagsRemove(key.uid, ["\\Seen"], { uid: true });
        if (!updated) throw new ClientError("BAD_REQUEST", "Could not update the read state.");
      }
      if (input.archived !== undefined && input.archived !== (key.folder === "archived")) {
        const destination = input.archived
          ? imapFolderPath(await client.list(), "archived")
          : "INBOX";
        // Avoid MOVE's COPY+EXPUNGE fallback; never expunge a folder on a server without MOVE.
        if (!destination || !client.capabilities.has("MOVE"))
          throw new ClientError(
            "BAD_REQUEST",
            "This mail server does not support moving to Archive.",
          );
        if (!(await client.messageMove(key.uid, destination, { uid: true })))
          throw new ClientError("BAD_REQUEST", "Could not move this message.");
      }
      return { threadId: input.threadId, updated: 1 };
    });
  }

  async send(actor: MailActor, draft: MailDraft) {
    const account = await this.load(this.deps, actor, draft.mailboxId);
    if (!account.smtpHost)
      throw new ClientError("BAD_REQUEST", "Connect an SMTP server to send mail.");
    if (draft.to.length + (draft.cc?.length ?? 0) > 10)
      throw new ClientError("BAD_REQUEST", "Send to at most 10 recipients.");
    let subject = draft.subject;
    let inReplyTo: string | undefined;
    if (draft.inReplyToMessageId) {
      const thread = await this.getThread(actor, account.id, draft.inReplyToMessageId);
      if (!thread) throw new ClientError("NOT_FOUND", "The message to reply to was not found.");
      subject ??= /^re:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`;
      inReplyTo = thread.messages[0]?.messageId ?? undefined;
    }
    if (!subject?.trim()) throw new ClientError("BAD_REQUEST", "Enter a subject.");
    const messageId = `<${randomUUID()}@${account.address.split("@").at(-1)}>`;
    const composer = nodemailer.createTransport({
      streamTransport: true,
      buffer: true,
      newline: "windows",
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    const cc = draft.cc ?? [];
    const message = await composer.sendMail({
      from: account.address,
      to: draft.to,
      cc,
      subject,
      text: draft.text,
      messageId,
      inReplyTo,
      references: inReplyTo,
    });
    const raw = message.message;
    if (!Buffer.isBuffer(raw)) throw new ClientError("BAD_REQUEST", "Could not compose email.");
    const smtp = await smtpTransport({ ...account, host: account.smtpHost });
    try {
      const result = await smtp.sendMail({
        raw,
        envelope: { from: account.address, to: [...draft.to, ...cc] },
      });
      if (result.rejected.length) throw new Error("Some recipients were rejected");
    } catch {
      // SMTP can fail after remote acceptance. Never automatically retry an uncertain delivery.
      throw new ClientError(
        "BAD_REQUEST",
        "Delivery was not confirmed. Check Sent before retrying.",
      );
    } finally {
      smtp.close();
    }
    // SMTP relays sometimes save their own Sent copy. If they don't, append it. Failure to save
    // a copy cannot turn an already accepted delivery into an error that encourages duplicate mail.
    try {
      await this.connect(account, async (client) => {
        const folder = await openFolder(client, "sent", false);
        if (!folder) return;
        const existing = await client.search(
          { header: { "message-id": messageId } },
          { uid: true },
        );
        if (existing && !existing.length) await client.append(folder.path, raw, ["\\Seen"]);
      });
    } catch {
      /* Sending succeeded; a Sent copy could not be confirmed. */
    }
    return {
      id: messageId,
      threadId: messageId,
      messageId,
      from: account.address,
      to: draft.to,
      cc,
    };
  }

  async listLabels(actor: MailActor, mailboxId: string) {
    await this.load(this.deps, actor, mailboxId);
    return [];
  }
  async createLabel() {
    return unsupported();
  }
  async deleteLabel() {
    return unsupported();
  }
  async setThreadLabels() {
    return unsupported();
  }
}
