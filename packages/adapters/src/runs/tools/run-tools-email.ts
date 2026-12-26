import { setTimeout as sleep } from "node:timers/promises";
import {
  BOT_EMAIL_NAME_TAKEN,
  BotEmailNameSchema,
  BotEmailRecipientSchema,
} from "@rakazo/contracts";
import { attachmentComputerPath, redactSecrets } from "@rakazo/core";
import { emailHtmlFromMarkdown } from "@rakazo/core/email-markdown";
import { botEmailApprovalRecipients, claimBotEmailName, storedEmailAttachments } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { redactConnectorPayload } from "../../integrations/connector-safety.js";
import { botEmailSubject, botReplySender } from "../../providers/mail/bot/bot-mail-provider.js";
import {
  BOT_EMAIL_SEND_RECIPIENTS_MAX,
  BOT_EMAIL_SEND_TEXT_MAX_CHARS,
  BOT_EMAIL_SUBJECT_MAX_CHARS,
  botEmailMatchesQuery,
  buildBotEmailSearchQuery,
  deleteBotEmailMessagesCore,
  sendBotEmailCore,
} from "../../providers/mail/bot/index.js";
import type { RunContext } from "../assembly/run-context.js";
import { argsError } from "../turn/tool-args.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";

/** Longest a read_email call waits for mail to arrive, well inside a run's lease renewal. */
export const READ_EMAIL_MAX_WAIT_SECONDS = 120;
/** Body text one read returns; a longer email continues from nextTextOffset. */
const TEXT_PAGE_CHARS = 8_000;
const PREVIEW_CHARS = 160;
const POLL_MS = 3_000;
/** Emails one delete_email call removes. */
const DELETE_EMAIL_MAX_IDS = 50;
/** Emails a search fetches to check once decrypted, as blind-index matches can be false. */
const SEARCH_CANDIDATES = 100;

const ReadEmailSchema = z
  .object({
    id: z.string().trim().min(1).max(100).optional(),
    query: z.string().trim().max(200).optional(),
    since: z.iso.datetime({ offset: true }).optional(),
    before: z.iso.datetime({ offset: true }).optional(),
    waitSeconds: z.number().int().min(0).max(READ_EMAIL_MAX_WAIT_SECONDS).optional(),
    textOffset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

const DeleteEmailSchema = z
  .object({
    ids: z.array(z.string().trim().min(1).max(100)).min(1).max(DELETE_EMAIL_MAX_IDS),
  })
  .strict();

function sender(email: { fromName: string; fromAddress: string }): string {
  return email.fromName ? `${email.fromName} <${email.fromAddress}>` : email.fromAddress;
}

async function readEmail(ctx: RunContext, call: ToolCall) {
  const parsed = ReadEmailSchema.safeParse(call.args);
  if (!parsed.success) {
    return call.finish({ error: argsError(parsed.error) });
  }
  const input = parsed.data;
  const { deps, bot, run } = ctx;
  // The inbox is the owner's mail: only their own runs of their own bot read it.
  if (run.userId !== bot.userId) return call.finish({ error: "Only the bot's owner can do that." });

  if (input.id) {
    const email = await deps.prisma.botEmailMessage.findFirst({
      where: { id: input.id, botId: bot.id },
    });
    if (!email) return call.finish({ error: "No email with that id in your inbox." });
    const offset = input.textOffset ?? 0;
    // Masked whole before paging, so a secret split across two pages is still caught.
    const body = redactSecrets(email.text, ctx.secrets);
    const text = body.slice(offset, offset + TEXT_PAGE_CHARS);
    const files = storedEmailAttachments(email);
    const kept = files.flatMap((file) =>
      file.artifactId && file.mimeType
        ? [
            {
              kind: "file" as const,
              artifactId: file.artifactId,
              name: file.name,
              mimeType: file.mimeType,
              size: file.size ?? 0,
            },
          ]
        : [],
    );
    // Copied before the bot's next computer tool, where history tools put files too.
    ctx.computer.copyEarlierFiles(kept);
    // A service can echo a password or code the bot holds as a secret.
    const shown = redactConnectorPayload(
      {
        id: email.id,
        from: sender(email),
        ...(email.sent ? { sent: true } : { verified: email.verified }),
        to: email.to,
        ...(email.cc.length ? { cc: email.cc } : {}),
        subject: email.subject,
        receivedAt: email.receivedAt.toISOString(),
        text,
        ...(offset + TEXT_PAGE_CHARS < body.length
          ? { nextTextOffset: offset + TEXT_PAGE_CHARS }
          : {}),
        ...(files.length
          ? {
              files: files.map((file) =>
                file.artifactId && file.mimeType
                  ? {
                      name: file.name,
                      path: attachmentComputerPath(file.artifactId, file.mimeType),
                    }
                  : { name: file.name, unavailable: true },
              ),
            }
          : {}),
      },
      ctx.secrets,
    );
    return call.finish({ untrusted: true, email: shown });
  }

  const startedAt = Date.now();
  const where = {
    botId: bot.id,
    // Waiting is for mail to arrive, so what the bot sent never ends it.
    ...(input.waitSeconds ? { sent: false } : {}),
    ...(input.since || input.before
      ? {
          receivedAt: {
            ...(input.since ? { gt: new Date(input.since) } : {}),
            ...(input.before ? { lt: new Date(input.before) } : {}),
          },
        }
      : {}),
  };
  const limit = input.limit ?? 10;
  // After since: the newest email already looked at, so candidates a search checked and dropped
  // are not checked again by this wait or by a caller following nextSince.
  let checkedTo: Date | undefined;
  // Asked again on every look: a Space's first key can appear while the bot waits.
  const list = async () => {
    const search = input.query
      ? await buildBotEmailSearchQuery(deps.prisma, bot.spaceId, input.query)
      : undefined;
    const found = await deps.prisma.botEmailMessage.findMany({
      where: {
        ...where,
        ...(checkedTo ? { receivedAt: { ...where.receivedAt, gt: checkedTo } } : {}),
        ...search?.where,
      },
      // After since, oldest first, so following nextSince reads every new email in order.
      orderBy: { receivedAt: input.since ? ("asc" as const) : ("desc" as const) },
      take: search?.check ? SEARCH_CANDIDATES : limit,
      select: {
        id: true,
        fromAddress: true,
        fromName: true,
        verified: true,
        sent: true,
        subject: true,
        receivedAt: true,
        text: true,
        attachments: true,
      },
    });
    if (!search?.check) return found;
    const matches = found.filter((email) => botEmailMatchesQuery(email, input.query!));
    if (input.since)
      checkedTo =
        (matches.length >= limit ? matches[limit - 1] : found.at(-1))?.receivedAt ?? checkedTo;
    return matches.slice(0, limit);
  };
  let emails = await list();
  const deadline = startedAt + (input.waitSeconds ?? 0) * 1000;
  // The last look lands on the deadline, so a wait shorter than one poll still waits.
  for (
    let left = deadline - Date.now();
    emails.length === 0 && left > 0;
    left = deadline - Date.now()
  ) {
    await sleep(Math.min(POLL_MS, left), undefined, { signal: ctx.context.signal });
    emails = await list();
  }
  // Where the next look starts, on the inbox's own clock: the newest email shown here, or the
  // caller's since when nothing new arrived.
  const newest = input.since ? emails.at(-1) : emails[0];
  const nextSince = (checkedTo ?? newest?.receivedAt)?.toISOString() ?? input.since;
  const listed = emails.map((email) => ({
    id: email.id,
    from: sender(email),
    ...(email.sent ? { sent: true } : { verified: email.verified }),
    subject: email.subject,
    receivedAt: email.receivedAt.toISOString(),
    preview: redactSecrets(email.text, ctx.secrets)
      .slice(0, PREVIEW_CHARS)
      .replace(/\s+/g, " ")
      .trim(),
    ...(storedEmailAttachments(email).length
      ? { files: storedEmailAttachments(email).length }
      : {}),
  }));
  return call.finish({
    untrusted: true,
    ...(nextSince ? { nextSince } : {}),
    emails: redactConnectorPayload(listed, ctx.secrets),
  });
}

async function deleteEmail(ctx: RunContext, call: ToolCall) {
  const parsed = DeleteEmailSchema.safeParse(call.args);
  if (!parsed.success) {
    return call.finish({ error: argsError(parsed.error) });
  }
  const { deps, bot, run } = ctx;
  if (run.userId !== bot.userId) return call.finish({ error: "Only the bot's owner can do that." });
  // Only mail it received: the bot's own sent mail stays as its record of what went out.
  const count = await deleteBotEmailMessagesCore(deps.prisma, bot.id, parsed.data.ids);
  if (count > 0 && deps.events?.publishSpaceChange) {
    await bestEffort(
      "publish mail space change",
      deps.events.publishSpaceChange(run.spaceId, "mail"),
    );
  }
  return call.finish({ deleted: count });
}

/** The owner gives the bot its permanent address from chat. */
async function claimEmailAddress(ctx: RunContext, call: ToolCall) {
  const { deps, bot, run } = ctx;
  const domain = deps.inboundEmailDomain;
  if (!domain) return call.finish({ error: "This server doesn't receive email." });
  if (run.userId !== bot.userId) return call.finish({ error: "Only the bot's owner can do that." });
  const parsed = BotEmailNameSchema.safeParse(call.args.name);
  if (!parsed.success) {
    return call.finish({ error: parsed.error.issues[0]?.message ?? "Choose another name." });
  }
  const result = await claimBotEmailName(deps.prisma, bot.id, parsed.data);
  if (result === "taken")
    return call.finish({ error: `${BOT_EMAIL_NAME_TAKEN}. Ask for another.` });
  if (result === "has-another") {
    const current = await deps.prisma.botEmailAddress.findUnique({
      where: { botId: bot.id },
      select: { name: true },
    });
    return call.finish({
      error: "You already have an address, and it can't change.",
      address: current ? `${current.name}@${domain}` : undefined,
    });
  }
  return call.finish({ address: `${parsed.data}@${domain}` });
}

/** Reference links repeat their address wherever they are used, so the HTML has its own limit. */
const SEND_HTML_MAX_CONTENT_CHARS = 500_000;

const Recipients = z
  .union([BotEmailRecipientSchema, z.array(BotEmailRecipientSchema)])
  .transform((value) => (Array.isArray(value) ? value : [value]));
const SendEmailSchema = z
  .object({
    to: Recipients.refine((list) => list.length > 0, "Name at least one recipient."),
    cc: Recipients.optional(),
    subject: z.string().trim().max(BOT_EMAIL_SUBJECT_MAX_CHARS).optional(),
    text: z.string().trim().min(1).max(BOT_EMAIL_SEND_TEXT_MAX_CHARS),
    markdown: z.boolean().optional(),
    inReplyTo: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

export async function emailApprovalPreview(ctx: RunContext, args: Record<string, unknown>) {
  const { bot, run, deps } = ctx;
  if (!deps.email || !deps.inboundEmailDomain || bot.userId !== run.userId) return;
  const parsed = SendEmailSchema.safeParse(args);
  if (!parsed.success) return;
  const { to, cc = [], inReplyTo, subject, text } = parsed.data;
  const recipients = [...to, ...cc];
  const secrets = ctx.secrets.map((s) => s.toLowerCase());
  if (
    recipients.length > BOT_EMAIL_SEND_RECIPIENTS_MAX ||
    recipients.some((a) => redactSecrets(a.toLowerCase(), secrets) !== a.toLowerCase())
  )
    return;
  const original = inReplyTo
    ? await deps.prisma.botEmailMessage.findFirst({
        where: { id: inReplyTo, botId: bot.id },
        select: { subject: true, verified: true, sent: true, receivedAt: true, fromAddress: true },
      })
    : null;
  if (inReplyTo && !original) return;
  const blocked = await botEmailApprovalRecipients(deps.prisma, {
    botId: bot.id,
    userId: run.userId,
    recipients,
    verifiedReplySender: botReplySender(original, deps.inboundEmailDomain),
  });
  if (!blocked.length) return;
  return {
    blocked,
    to,
    cc,
    subject: botEmailSubject(subject, original, ctx.secrets),
    text: redactSecrets(text, ctx.secrets),
  };
}

/** Email from the bot's own address; replies come back to its inbox. */
async function sendEmail(ctx: RunContext, call: ToolCall) {
  const { deps, bot, run } = ctx;
  const domain = deps.inboundEmailDomain;
  if (!deps.email || !domain) return call.finish({ error: "This server can't send email." });
  if (run.userId !== bot.userId) return call.finish({ error: "Only the bot's owner can do that." });
  const parsed = SendEmailSchema.safeParse(call.args);
  if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
  const input = parsed.data;
  const cc = input.cc ?? [];
  if (input.to.length + cc.length > BOT_EMAIL_SEND_RECIPIENTS_MAX) {
    return call.finish({
      error: `Send to at most ${BOT_EMAIL_SEND_RECIPIENTS_MAX} people at once.`,
    });
  }
  // An address can carry a secret out as surely as the body, and can't be redacted into another.
  // Compared lowercased, so a change of case can't slip a secret past.
  const secrets = ctx.secrets.map((secret) => secret.toLowerCase());
  if (
    [...input.to, ...cc].some(
      (address) => redactSecrets(address.toLowerCase(), secrets) !== address.toLowerCase(),
    )
  ) {
    return call.finish({ error: "A recipient's address contains a secret. Don't send it." });
  }
  // Secrets this run has used never leave in an email, whatever the bot was asked to write.
  const text = redactSecrets(input.text, ctx.secrets);
  if (text.length > BOT_EMAIL_SEND_TEXT_MAX_CHARS) {
    return call.finish({ error: "The email is too long once secrets are removed. Shorten it." });
  }
  let html: string | undefined;
  if (input.markdown) {
    let formatted: ReturnType<typeof emailHtmlFromMarkdown>;
    try {
      formatted = emailHtmlFromMarkdown(text, {
        redact: (value) => redactSecrets(value, ctx.secrets),
        maxChars: SEND_HTML_MAX_CONTENT_CHARS,
      });
    } catch (error) {
      // Markdown nested deeply enough overflows the renderer's stack.
      if (!(error instanceof RangeError)) throw error;
      return call.finish({ error: "This email can't be formatted. Simplify its Markdown." });
    }
    if (!formatted) {
      return call.finish({ error: "The formatted email is too long. Shorten it." });
    }
    if (redactSecrets(formatted.visibleText, ctx.secrets) !== formatted.visibleText) {
      return call.finish({ error: "The formatted email would show a secret. Don't send it." });
    }
    html = formatted.html;
  }
  const subject = input.subject ? redactSecrets(input.subject, ctx.secrets) : undefined;

  const outcome = await sendBotEmailCore(
    { prisma: deps.prisma, email: deps.email, inboundEmailDomain: domain, events: deps.events },
    {
      actor: { spaceId: bot.spaceId, userId: run.userId },
      bot,
      to: input.to,
      cc,
      subject,
      text,
      html,
      inReplyToMessageId: input.inReplyTo,
      approvedRecipients:
        call.applied?.effect.status === "approved"
          ? call.applied.effect.approvedEmailRecipients
          : undefined,
      idempotencyKey: call.effectKey,
      secrets: ctx.secrets,
    },
  );
  if (!outcome.ok) {
    return call.finish({
      error:
        outcome.code === "recipient_disabled"
          ? outcome.message +
            " Do not retry. Tell the owner external recipient approvals are disabled for this account by the server administrator."
          : outcome.code === "recipient"
            ? outcome.message +
              " Do not retry. Tell the owner the bot mailbox cannot send to this address."
            : outcome.message,
      ...(outcome.existingId ? { id: outcome.existingId } : {}),
    });
  }
  if (deps.events?.publishSpaceChange) {
    await bestEffort(
      "publish mail space change",
      deps.events.publishSpaceChange(run.spaceId, "mail"),
    );
  }
  const { id, from, to } = outcome.result;
  return call.finish({
    sent: true,
    id,
    from,
    to,
    ...(outcome.result.cc.length ? { cc: outcome.result.cc } : {}),
  });
}

/** The bot's own address and inbox: mail anyone sent to it, and mail it sends. */
export const emailTools: ToolHandlers = {
  read_email: readEmail,
  delete_email: deleteEmail,
  claim_email_address: claimEmailAddress,
  send_email: sendEmail,
};
