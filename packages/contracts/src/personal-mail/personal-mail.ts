import * as z from "zod";

const key = z.string().min(1).max(998);
const label = z.string().max(512);
const address = z.email().max(320);

export const MAIL_TEXT_MAX = 20_000;

const MailboxName = z.enum(["inbox", "sent"]);

export const MailActions = {
  search_mac_mail: z.strictObject({
    query: z.string().trim().min(1).max(200),
    mailbox: MailboxName.optional(),
    limit: z.number().int().min(1).max(25).optional(),
  }),
  read_mac_mail: z.strictObject({
    messageId: key,
    copyId: key.optional(),
    mailbox: MailboxName.optional(),
    account: label.optional(),
  }),
  draft_mac_mail: z.strictObject({
    to: z.array(address).min(1).max(20),
    cc: z.array(address).max(20).optional(),
    subject: z.string().trim().min(1).max(300),
    text: z.string().max(MAIL_TEXT_MAX),
  }),
};

export const MailOperation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("search_mac_mail"), input: MailActions.search_mac_mail }),
  z.strictObject({ action: z.literal("read_mac_mail"), input: MailActions.read_mac_mail }),
  z.strictObject({ action: z.literal("draft_mac_mail"), input: MailActions.draft_mac_mail }),
]);
export type MailOperation = z.infer<typeof MailOperation>;

const MailSummary = z.object({
  messageId: key,
  copyId: key.optional(),
  mailbox: MailboxName,
  account: label,
  from: label,
  subject: label,
  receivedAt: z.iso.datetime({ offset: true }),
});

export const MailResults = {
  search_mac_mail: z.object({
    messages: z.array(MailSummary).max(25),
    truncated: z.boolean().optional(),
  }),
  read_mac_mail: MailSummary.extend({
    to: z.array(label).max(100),
    cc: z.array(label).max(100),
    text: z.string().max(MAIL_TEXT_MAX),
    truncated: z.boolean().optional(),
  }),
  draft_mac_mail: z.object({ subject: label }),
};
