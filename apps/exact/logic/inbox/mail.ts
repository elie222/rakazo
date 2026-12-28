import type { MailFolderView, SendMailInput } from "@rakazo/contracts";
import {
  BOT_EMAIL_SEND_RECIPIENTS_MAX,
  BotEmailRecipientSchema,
} from "@rakazo/contracts/bot-email";
import type { Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";

function addresses(raw: string) {
  if (!raw.trim()) return [];
  const parts = raw
    .trim()
    .split(/[\s,;]+/)
    .filter(Boolean);
  return parts.map((part) => {
    const parsed = BotEmailRecipientSchema.safeParse(part);
    if (!parsed.success) throw new Refusal("Use email addresses separated by commas.");
    return parsed.data;
  });
}

function recipients(to: string, cc: string) {
  const required = addresses(to);
  if (!required.length) throw new Refusal("Enter a recipient.");
  const copies = addresses(cc);
  if (required.length + copies.length > BOT_EMAIL_SEND_RECIPIENTS_MAX) {
    throw new Refusal(`Send to at most ${BOT_EMAIL_SEND_RECIPIENTS_MAX} people at once.`);
  }
  return { to: required, cc: copies };
}

export const mailSources: Pick<
  Sources,
  | "mailAccounts"
  | "mailRows"
  | "mailDetail"
  | "changeMailState"
  | "reviewMail"
  | "sendWorkspaceMail"
> = {
  mailAccounts: async ([space], store) =>
    space
      ? (await rpc(store, "mail/mailboxes", undefined, { space })).map((account) => ({
          id: account.id,
          address: account.address,
        }))
      : [],
  mailRows: async ([space, mailboxId, view, search], store) => {
    if (!space || !mailboxId) return [];
    const folder: MailFolderView =
      view === "unread" || view === "sent" || view === "archived" ? view : "inbox";
    const { threads } = await rpc(
      store,
      "mail/threads",
      { mailboxId, folder, ...(search.trim() ? { search: search.trim() } : {}) },
      { space },
    );
    return threads
      .filter((t) => t.mailboxId === mailboxId)
      .map((t) => ({
        id: t.id,
        title: t.subject || "(No subject)",
        sender: t.fromName || t.fromAddress,
        last: t.lastMessageId,
        unread: t.unread,
      }));
  },
  mailDetail: async ([space, mailboxId, threadId], store) => {
    const detail =
      space && mailboxId && threadId
        ? await rpc(store, "mail/thread", { mailboxId, threadId }, { space })
        : null;
    if (detail && (detail.mailboxId !== mailboxId || detail.id !== threadId))
      throw new Refusal("This conversation is unavailable.");
    const messages = detail?.messages ?? [];
    const latest = messages.at(-1);
    const inbound = messages.findLast((message) => !message.sent);
    const target = BotEmailRecipientSchema.safeParse(inbound?.fromAddress ?? latest?.to[0]);
    return {
      title: detail?.subject || "(No subject)",
      last: latest?.id ?? "",
      target: target.success ? target.data : "",
      replyId: inbound?.id ?? latest?.id ?? "",
      unread: messages.some((m) => !m.sent && m.readAt === null),
      archived: messages.length > 0 && messages.every((m) => Boolean(m.archivedAt)),
      messages: messages.map((m) => ({
        id: m.id,
        from: m.fromAddress,
        body: m.text,
        to: m.to.join(", "),
        files: m.attachments.map((file) => file.name).join(", "),
      })),
    };
  },
  changeMailState: ([space, mailboxId, threadId, throughMessageId, field, enabled], store) =>
    reply(async () => {
      await rpc(
        store,
        "mail/setThreadState",
        {
          mailboxId,
          threadId,
          throughMessageId,
          ...(field === "read" ? { read: enabled } : { archived: enabled }),
        },
        { space },
      );
    }),
  reviewMail: ([open, to, cc]) => {
    if (!open) return { to: "", cc: "", error: "" };
    try {
      const parsed = recipients(to, cc);
      return { to: parsed.to.join(", "), cc: parsed.cc.join(", "), error: "" };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { to: "", cc: "", error: error.message };
    }
  },
  sendWorkspaceMail: ([space, draft], store) =>
    reply(async () => {
      const { to, cc } = recipients(draft.to, draft.cc);
      const input: SendMailInput = {
        mailboxId: draft.mailbox,
        to,
        text: draft.body.trim(),
        ...(draft.replyId
          ? { inReplyToMessageId: draft.replyId }
          : { subject: draft.subject.trim(), ...(cc.length ? { cc } : {}) }),
      };
      await rpc(store, "mail/send", input, { space });
    }),
};
