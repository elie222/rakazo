import type {
  MailActor,
  MailDraft,
  MailFolder,
  MailLabel,
  MailListThreadsInput,
  MailMailbox,
  MailMessage,
  MailProvider,
  MailSendResult,
  MailThreadDetail,
  MailThreadPage,
  MailThreadStateInput,
  MailThreadSummary,
  TransactionalEmailProvider,
} from "@rakazo/adapter-kit";
import { BotEmailRecipientSchema, Id } from "@rakazo/contracts";
import { ClientError, errorMessage, matchesSearchQuery, redactSecrets } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  contentEncryptionOf,
  createRowId,
  isUniqueViolation,
  Prisma,
  reserveBotEmailSend,
  storedEmailAttachments,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import * as z from "zod";
import {
  BOT_EMAIL_SEND_RECIPIENTS_MAX,
  BOT_EMAIL_SEND_TEXT_MAX_CHARS,
  BOT_EMAIL_SUBJECT_MAX_CHARS,
} from "./bot-mail-limits.js";
import {
  effectiveThreadId,
  makeOutboundMessageId,
  makeReplyToAddress,
} from "./bot-mail-threading.js";

const MAX_REFERENCES = 20;
const SNIPPET_CHARS = 160;
const SEARCHED_FIELDS = ["fromAddress", "fromName", "subject", "text"] as const;
const DEFAULT_THREAD_LIMIT = 50;
const MAX_THREAD_SCAN_MESSAGES = 500;

type BotMailProviderDeps = {
  prisma: PrismaClient;
  email?: TransactionalEmailProvider;
  inboundEmailDomain?: string;
};

/** Where a page of conversations stopped, in the order `listThreads` reads them. */
const ThreadCursorSchema = z.object({
  lastMessageAt: z.iso.datetime(),
  botId: Id,
  threadId: Id,
});

function encodeThreadCursor(cursor: z.infer<typeof ThreadCursorSchema>): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeThreadCursor(value: string) {
  try {
    return ThreadCursorSchema.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")));
  } catch {
    throw new ClientError("BAD_REQUEST", "Invalid mail cursor");
  }
}

type BotEmailRow = {
  id: string;
  botId: string;
  threadId: string | null;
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
  readAt: Date | null;
  archivedAt: Date | null;
  receivedAt: Date;
  attachments: unknown;
  labels?: Array<{ labelId: string }>;
};

/** Build a Prisma where-clause + post-decrypt flag for searching BotEmailMessage rows. */
export async function buildBotEmailSearchQuery(
  prisma: PrismaClient,
  spaceId: string,
  query: string,
) {
  const plaintext = SEARCHED_FIELDS.map((field) => ({
    [field]: { contains: query, mode: "insensitive" as const },
  }));
  const encryption = contentEncryptionOf(prisma);
  const keyTokens = encryption
    ? await encryption.messageSearchTokens(spaceId, query, "prefix")
    : [];
  if (!keyTokens.length) return { where: { OR: plaintext }, check: false };
  const tokenSets = keyTokens.filter((tokens) => tokens.length);
  if (!tokenSets.length) return { where: {}, check: true };
  const encrypted = tokenSets.map((tokens) => ({ searchTokens: { hasEvery: tokens } }));
  return { where: { OR: [...encrypted, ...plaintext] }, check: true };
}

/** Check whether a decrypted BotEmailMessage matches a search query. */
export function botEmailMatchesQuery(
  email: { fromAddress: string; fromName: string; subject: string; text: string },
  query: string,
): boolean {
  return matchesSearchQuery(query, ...SEARCHED_FIELDS.map((field) => email[field]));
}

function toMailMessage(row: BotEmailRow): MailMessage {
  return {
    id: row.id,
    threadId: effectiveThreadId(row),
    mailboxId: row.botId,
    messageId: row.messageId,
    references: row.references,
    fromAddress: row.fromAddress,
    fromName: row.fromName,
    to: row.to,
    cc: row.cc,
    subject: row.subject,
    text: row.text,
    sent: row.sent,
    verified: row.verified,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    receivedAt: row.receivedAt.toISOString(),
    attachments: storedEmailAttachments(row),
    labelIds: row.labels ? row.labels.map((l) => l.labelId) : [],
  };
}

function snippetOf(text: string): string {
  return text.slice(0, SNIPPET_CHARS).replace(/\s+/g, " ").trim();
}

/** Group flat BotEmailMessage rows into sorted MailThreadSummary items and filter by folder/label. */
export function groupRowsIntoThreadSummaries(
  rows: readonly BotEmailRow[],
  options: { folder: MailFolder; labelId?: string },
): MailThreadSummary[] {
  const byThread = new Map<string, BotEmailRow[]>();
  for (const row of rows) {
    const key = `${row.botId}:${effectiveThreadId(row)}`;
    const list = byThread.get(key);
    if (list) list.push(row);
    else byThread.set(key, [row]);
  }

  const summaries: MailThreadSummary[] = [];
  for (const group of byThread.values()) {
    group.sort(
      (a, b) => a.receivedAt.getTime() - b.receivedAt.getTime() || a.id.localeCompare(b.id),
    );
    const first = group[0]!;
    const latest = group.at(-1)!;
    const threadId = effectiveThreadId(first);
    const labelIds = [...new Set(group.flatMap((m) => (m.labels ?? []).map((l) => l.labelId)))];

    if (options.labelId && !labelIds.includes(options.labelId)) continue;

    const hasActiveInbound = group.some((m) => !m.sent && m.archivedAt === null);
    const hasUnread = group.some((m) => !m.sent && m.readAt === null && m.archivedAt === null);
    const hasSent = group.some((m) => m.sent);
    const isArchived = group.every((m) => m.archivedAt !== null);

    if (!options.labelId) {
      if (options.folder === "inbox" && !hasActiveInbound) continue;
      if (options.folder === "sent" && !hasSent) continue;
      if (options.folder === "archived" && !isArchived) continue;
      if (options.folder === "unread" && !hasUnread) continue;
    }

    const participants = [
      ...new Set(
        group.map((m) => (m.fromName ? m.fromName : m.fromAddress)).filter((name) => Boolean(name)),
      ),
    ];

    summaries.push({
      id: threadId,
      mailboxId: first.botId,
      subject: first.subject || latest.subject,
      snippet: snippetOf(latest.text),
      fromAddress: latest.fromAddress,
      fromName: latest.fromName,
      participants,
      lastMessageId: latest.id,
      lastMessageAt: latest.receivedAt.toISOString(),
      messageCount: group.length,
      // An archived conversation can be marked unread; only the Unread folder leaves it out.
      unread: isArchived ? group.some((m) => !m.sent && m.readAt === null) : hasUnread,
      archived: isArchived,
      hasSent,
      hasAttachments: group.some((m) => storedEmailAttachments(m).length > 0),
      labelIds,
    });
  }

  return summaries.sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
}

type SendBotEmailErrorCode =
  | "not_configured"
  | "forbidden"
  | "no_address"
  | "reply_not_found"
  | "invalid_recipients"
  | "too_many_recipients"
  | "missing_subject"
  | "text_too_long"
  | "interrupted"
  | "limit"
  | "too_many"
  | "disabled"
  | "unverified"
  | "recipient"
  | "recipient_disabled"
  | "send_failed";

type SendBotEmailCoreResult =
  | { ok: true; result: MailSendResult }
  | { ok: false; code: SendBotEmailErrorCode; message: string; existingId?: string };

/**
 * Shared send core for both BotMailProvider.send (UI/RPC) and `send_email` (bot tool).
 * Enforces owner-only auth, daily send limits (`reserveBotEmailSend`), outbound Message-ID,
 * plus-tagged Reply-To fallback, threadId assignment, and `readAt = now()`.
 */
export async function sendBotEmailCore(
  deps: BotMailProviderDeps,
  input: {
    actor: MailActor;
    bot: { id: string; spaceId: string; userId: string; name: string };
    to: string[];
    cc?: string[];
    subject?: string;
    text: string;
    /** An HTML alternative to text, already redacted by the caller. */
    html?: string;
    inReplyToMessageId?: string;
    approvedRecipients?: string[] | undefined;
    idempotencyKey?: string;
    secrets?: readonly string[];
  },
): Promise<SendBotEmailCoreResult> {
  const domain = deps.inboundEmailDomain;
  if (!deps.email || !domain) {
    return { ok: false, code: "not_configured", message: "This server can't send email." };
  }
  if (input.bot.spaceId !== input.actor.spaceId || input.bot.userId !== input.actor.userId) {
    return { ok: false, code: "forbidden", message: "Only the bot's owner can do that." };
  }
  const cc = input.cc ?? [];
  if (input.to.length === 0) {
    return { ok: false, code: "invalid_recipients", message: "Name at least one recipient." };
  }
  if (input.to.length + cc.length > BOT_EMAIL_SEND_RECIPIENTS_MAX) {
    return {
      ok: false,
      code: "too_many_recipients",
      message: `Send to at most ${BOT_EMAIL_SEND_RECIPIENTS_MAX} people at once.`,
    };
  }
  for (const addr of [...input.to, ...cc]) {
    if (!BotEmailRecipientSchema.safeParse(addr).success) {
      return { ok: false, code: "invalid_recipients", message: `Invalid recipient: ${addr}` };
    }
  }
  if (input.text.length === 0 || input.text.length > BOT_EMAIL_SEND_TEXT_MAX_CHARS) {
    return {
      ok: false,
      code: "text_too_long",
      message: "The email body is empty or exceeds the maximum length.",
    };
  }

  const emailAddr = await deps.prisma.botEmailAddress.findUnique({
    where: { botId: input.bot.id },
    select: { name: true },
  });
  if (!emailAddr) {
    return { ok: false, code: "no_address", message: "You don't have an email address yet." };
  }
  const address = `${emailAddr.name}@${domain}`;

  const original = input.inReplyToMessageId
    ? await deps.prisma.botEmailMessage.findFirst({
        where: { id: input.inReplyToMessageId, botId: input.bot.id },
        select: {
          id: true,
          threadId: true,
          subject: true,
          messageId: true,
          references: true,
          fromAddress: true,
          verified: true,
          sent: true,
          receivedAt: true,
        },
      })
    : null;
  if (input.inReplyToMessageId && !original) {
    return { ok: false, code: "reply_not_found", message: "No email with that id in your inbox." };
  }

  const subject = botEmailSubject(input.subject, original, input.secrets);
  if (!subject) {
    return { ok: false, code: "missing_subject", message: "Give the email a subject." };
  }

  const parent = original?.messageId ?? original?.references.at(-1);
  const references = original?.messageId
    ? [...original.references, original.messageId].slice(-MAX_REFERENCES)
    : (original?.references ?? []);

  const rowId = createRowId();
  const key = input.idempotencyKey ? `sent:${input.idempotencyKey}` : `sent:mail:${rowId}`;
  if (input.idempotencyKey) {
    const earlier = await deps.prisma.botEmailMessage.findUnique({
      where: { botId_key: { botId: input.bot.id, key } },
      select: { id: true },
    });
    if (earlier) {
      return {
        ok: false,
        code: "interrupted",
        message:
          "An earlier attempt to send this email was interrupted and may or may not have gone out. Tell your owner instead of sending it again.",
        existingId: earlier.id,
      };
    }
  }

  const verifiedReplySender = botReplySender(original, domain);
  const reserved = await reserveBotEmailSend(deps.prisma, {
    userId: input.bot.userId,
    botId: input.bot.id,
    recipients: [...input.to, ...cc],
    verifiedReplySender,
    approvedRecipients: input.approvedRecipients,
  });
  if (typeof reserved === "string") {
    const errors: Record<typeof reserved, string> = {
      limit: "Your account has reached its email allowance for the last 24 hours. Try again later.",
      too_many:
        "This email has more recipients than your account's allowance. Send to fewer recipients.",
      disabled: "Email sending is paused for this account.",
      unverified: "Verify your account email before sending.",
    };
    return { ok: false, code: reserved, message: errors[reserved] };
  }

  if ("blocked" in reserved) {
    const blocked = reserved.blocked
      .map((address) => `${address} isn't approved for this bot.`)
      .join(" ");
    return reserved.ownerApprovals
      ? { ok: false, code: "recipient", message: blocked }
      : {
          ok: false,
          code: "recipient_disabled",
          message: `${blocked} External recipient approvals are disabled for this account.`,
        };
  }
  const threadId = original ? effectiveThreadId(original) : rowId;
  const outboundMessageId = makeOutboundMessageId(rowId, domain);
  const replyTo = makeReplyToAddress(emailAddr.name, threadId, domain);
  const now = new Date();

  // Saved before it goes: a retry after a crash finds it and never sends the email twice.
  const row = await deps.prisma.botEmailMessage.create({
    data: {
      id: rowId,
      spaceId: input.bot.spaceId,
      botId: input.bot.id,
      key,
      messageId: outboundMessageId,
      threadId,
      references,
      fromAddress: address,
      fromName: input.bot.name,
      verified: true,
      sent: true,
      readAt: now,
      to: input.to,
      cc,
      subject,
      text: input.text,
    },
    select: { id: true, threadId: true, messageId: true },
  });

  const headers: Record<string, string> = { "Message-ID": outboundMessageId };
  if (parent) {
    headers["In-Reply-To"] = parent;
    headers.References = references.join(" ");
  }

  try {
    await deps.email.send({
      from: `"${input.bot.name.replace(/["\\\r\n]/g, "")}" <${address}>`,
      replyTo,
      to: input.to,
      ...(cc.length ? { cc } : {}),
      subject,
      text: input.text,
      ...(input.html ? { html: input.html } : {}),
      headers,
    });
  } catch (error) {
    await bestEffort(
      "delete unsent bot email message after delivery error",
      deps.prisma.botEmailMessage.delete({ where: { id: row.id } }),
    );
    return {
      ok: false,
      code: "send_failed",
      message: `Sending failed (${errorMessage(error)}). It most likely did not go out.`,
    };
  }

  return {
    ok: true,
    result: {
      id: row.id,
      threadId: row.threadId ?? threadId,
      messageId: row.messageId ?? outboundMessageId,
      from: address,
      to: input.to,
      cc,
    },
  };
}

/** Delete non-sent BotEmailMessage rows owned by the bot. */
export async function deleteBotEmailMessagesCore(
  prisma: PrismaClient,
  botId: string,
  ids: readonly string[],
): Promise<number> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return 0;
  const { count } = await prisma.botEmailMessage.deleteMany({
    where: { id: { in: uniqueIds }, botId, sent: false },
  });
  return count;
}

export class BotMailProvider implements MailProvider {
  readonly id = "bot" as const;

  constructor(private readonly deps: BotMailProviderDeps) {}

  private async requireOwnedBot(actor: MailActor, mailboxId: string) {
    const bot = await this.deps.prisma.bot.findFirst({
      where: {
        id: mailboxId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        archivedAt: null,
      },
      select: {
        id: true,
        spaceId: true,
        userId: true,
        name: true,
        color: true,
        avatarSet: true,
        emailAddress: { select: { name: true } },
      },
    });
    if (!bot) {
      throw new ClientError("NOT_FOUND", "Mailbox not found");
    }
    return bot;
  }

  async listMailboxes(actor: MailActor): Promise<MailMailbox[]> {
    const domain = this.deps.inboundEmailDomain;
    const bots = await this.deps.prisma.bot.findMany({
      where: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        archivedAt: null,
        OR: [
          { emailAddress: { isNot: null } },
          { emailMessages: { some: { spaceId: actor.spaceId } } },
        ],
      },
      select: {
        id: true,
        name: true,
        color: true,
        avatarSet: true,
        emailAddress: { select: { name: true } },
      },
      orderBy: [{ pinned: "desc" }, { name: "asc" }],
    });
    if (bots.length === 0) return [];

    const unreadCounts = await this.deps.prisma.botEmailMessage.groupBy({
      by: ["botId"],
      where: {
        spaceId: actor.spaceId,
        botId: { in: bots.map((b) => b.id) },
        sent: false,
        readAt: null,
        archivedAt: null,
      },
      _count: { _all: true },
    });
    const unreadByBot = new Map(unreadCounts.map((row) => [row.botId, row._count._all]));

    return bots.map((bot) => ({
      id: bot.id,
      provider: "bot" as const,
      address: bot.emailAddress
        ? domain
          ? `${bot.emailAddress.name}@${domain}`
          : bot.emailAddress.name
        : null,
      displayName: bot.name,
      botId: bot.id,
      botColor: bot.color,
      botAvatarSet: bot.avatarSet,
      unreadCount: unreadByBot.get(bot.id) ?? 0,
    }));
  }

  async listThreads(actor: MailActor, input: MailListThreadsInput): Promise<MailThreadPage> {
    let botIds: string[];
    if (input.mailboxId) {
      const bot = await this.requireOwnedBot(actor, input.mailboxId);
      botIds = [bot.id];
    } else {
      const mailboxes = await this.listMailboxes(actor);
      botIds = mailboxes.map((m) => m.id);
    }
    const cursor = input.cursor ? decodeThreadCursor(input.cursor) : undefined;
    if (botIds.length === 0) return { threads: [], nextCursor: null };

    const limit = input.limit ?? DEFAULT_THREAD_LIMIT;
    const searchText = input.search?.trim();

    let searchFilter = Prisma.empty;
    if (searchText) {
      const search = await buildBotEmailSearchQuery(this.deps.prisma, actor.spaceId, searchText);
      const candidates = await this.deps.prisma.botEmailMessage.findMany({
        where: {
          spaceId: actor.spaceId,
          botId: { in: botIds },
          ...search.where,
        },
        orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
        take: MAX_THREAD_SCAN_MESSAGES,
        select: {
          id: true,
          botId: true,
          threadId: true,
          fromAddress: true,
          fromName: true,
          subject: true,
          text: true,
        },
      });
      const matchingCandidates = search.check
        ? candidates.filter((row) => botEmailMatchesQuery(row, searchText))
        : candidates;
      if (matchingCandidates.length === 0) return { threads: [], nextCursor: null };
      const matches = matchingCandidates.map(
        (row) => Prisma.sql`(${row.botId}, ${effectiveThreadId(row)})`,
      );
      searchFilter = Prisma.sql`AND (m."botId", COALESCE(m."threadId", m.id)) IN (${Prisma.join(matches)})`;
    }

    const havingClause = input.labelId
      ? Prisma.sql`BOOL_OR(EXISTS (
            SELECT 1 FROM "bot_email_message_labels" ml
            WHERE ml."messageId" = m.id AND ml."labelId" = ${input.labelId}
          ))`
      : input.folder === "sent"
        ? Prisma.sql`BOOL_OR(m.sent)`
        : input.folder === "archived"
          ? Prisma.sql`BOOL_AND(m."archivedAt" IS NOT NULL)`
          : input.folder === "unread"
            ? Prisma.sql`BOOL_OR(NOT m.sent AND m."readAt" IS NULL AND m."archivedAt" IS NULL)`
            : Prisma.sql`BOOL_OR(NOT m.sent AND m."archivedAt" IS NULL)`;
    const cursorFilter = cursor
      ? Prisma.sql`AND (MAX(m."receivedAt"), m."botId", COALESCE(m."threadId", m.id))
          < (${new Date(cursor.lastMessageAt)}, ${cursor.botId}, ${cursor.threadId})`
      : Prisma.empty;

    const found = await this.deps.prisma.$queryRaw<
      Array<{ botId: string; threadId: string; lastMessageAt: Date }>
    >(
      Prisma.sql`
          SELECT
            m."botId" AS "botId",
            COALESCE(m."threadId", m.id) AS "threadId",
            MAX(m."receivedAt") AS "lastMessageAt"
          FROM "bot_email_messages" m
          WHERE m."spaceId" = ${actor.spaceId}
            AND m."botId" IN (${Prisma.join(botIds)})
            ${searchFilter}
          GROUP BY m."botId", COALESCE(m."threadId", m.id)
          HAVING ${havingClause} ${cursorFilter}
          ORDER BY MAX(m."receivedAt") DESC, m."botId" DESC, COALESCE(m."threadId", m.id) DESC
          LIMIT ${limit + 1}
        `,
    );
    const matchedPairs = found.slice(0, limit);
    const last = matchedPairs.at(-1);
    if (!last) return { threads: [], nextCursor: null };

    const rows = await this.deps.prisma.botEmailMessage.findMany({
      where: {
        spaceId: actor.spaceId,
        OR: matchedPairs.map((pair) => ({
          botId: pair.botId,
          OR: [{ threadId: pair.threadId }, { id: pair.threadId, threadId: null }],
        })),
      },
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        botId: true,
        threadId: true,
        messageId: true,
        references: true,
        fromAddress: true,
        fromName: true,
        to: true,
        cc: true,
        subject: true,
        text: true,
        sent: true,
        verified: true,
        readAt: true,
        archivedAt: true,
        receivedAt: true,
        attachments: true,
        labels: { select: { labelId: true } },
      },
    });

    return {
      threads: groupRowsIntoThreadSummaries(rows, {
        folder: input.folder,
        labelId: input.labelId,
      }),
      nextCursor:
        found.length > limit
          ? encodeThreadCursor({ ...last, lastMessageAt: last.lastMessageAt.toISOString() })
          : null,
    };
  }

  async getThread(
    actor: MailActor,
    mailboxId: string,
    threadId: string,
  ): Promise<MailThreadDetail | null> {
    const bot = await this.requireOwnedBot(actor, mailboxId);
    const rows = await this.deps.prisma.botEmailMessage.findMany({
      where: {
        spaceId: actor.spaceId,
        botId: bot.id,
        OR: [{ threadId }, { id: threadId, threadId: null }],
      },
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        botId: true,
        threadId: true,
        messageId: true,
        references: true,
        fromAddress: true,
        fromName: true,
        to: true,
        cc: true,
        subject: true,
        text: true,
        sent: true,
        verified: true,
        readAt: true,
        archivedAt: true,
        receivedAt: true,
        attachments: true,
        labels: {
          select: {
            labelId: true,
            label: {
              select: { id: true, botId: true, name: true, color: true, createdAt: true },
            },
          },
        },
      },
    });

    if (rows.length === 0) return null;

    const labelMap = new Map<string, MailLabel>();
    for (const row of rows) {
      for (const link of row.labels) {
        if (!labelMap.has(link.label.id)) {
          labelMap.set(link.label.id, {
            id: link.label.id,
            mailboxId: link.label.botId,
            name: link.label.name,
            color: link.label.color,
            createdAt: link.label.createdAt.toISOString(),
          });
        }
      }
    }

    const messages = rows.map(toMailMessage);
    const subject = messages[0]?.subject ?? "";

    return {
      id: threadId,
      mailboxId: bot.id,
      subject,
      messages,
      labels: [...labelMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  async setThreadState(
    actor: MailActor,
    input: MailThreadStateInput,
  ): Promise<{ threadId: string; updated: number }> {
    const bot = await this.requireOwnedBot(actor, input.mailboxId);
    const threadFilter = {
      spaceId: actor.spaceId,
      botId: bot.id,
      OR: [{ threadId: input.threadId }, { id: input.threadId, threadId: null }],
    };

    let throughFilter: Record<string, unknown> = {};
    if (input.throughMessageId) {
      const boundary = await this.deps.prisma.botEmailMessage.findFirst({
        where: {
          ...threadFilter,
          id: input.throughMessageId,
        },
        select: { id: true, receivedAt: true },
      });
      if (!boundary) {
        throw new ClientError("NOT_FOUND", "Message not found in thread");
      }
      throughFilter = {
        AND: [
          {
            OR: [
              { receivedAt: { lt: boundary.receivedAt } },
              { receivedAt: boundary.receivedAt, id: { lte: boundary.id } },
            ],
          },
        ],
      };
    }

    const now = new Date();
    let updated = 0;

    if (input.read !== undefined) {
      const res = await this.deps.prisma.botEmailMessage.updateMany({
        where: {
          ...threadFilter,
          ...throughFilter,
          ...(input.read ? { readAt: null } : { sent: false }),
        },
        data: { readAt: input.read ? now : null },
      });
      updated += res.count;
    }

    if (input.archived !== undefined) {
      const res = await this.deps.prisma.botEmailMessage.updateMany({
        where: {
          ...threadFilter,
          ...throughFilter,
        },
        data: { archivedAt: input.archived ? now : null },
      });
      updated = Math.max(updated, res.count);
    }

    return { threadId: input.threadId, updated };
  }

  async send(actor: MailActor, draft: MailDraft): Promise<MailSendResult> {
    const bot = await this.requireOwnedBot(actor, draft.mailboxId);
    const outcome = await sendBotEmailCore(this.deps, {
      actor,
      bot,
      to: draft.to,
      cc: draft.cc,
      subject: draft.subject,
      text: draft.text,
      inReplyToMessageId: draft.inReplyToMessageId,
      idempotencyKey: draft.idempotencyKey,
    });
    if (!outcome.ok) {
      if (outcome.code === "send_failed") {
        throw new Error(outcome.message);
      }
      const status =
        outcome.code === "forbidden"
          ? "FORBIDDEN"
          : outcome.code === "reply_not_found" || outcome.code === "no_address"
            ? "NOT_FOUND"
            : outcome.code === "interrupted"
              ? "CONFLICT"
              : "BAD_REQUEST";
      throw new ClientError(status, outcome.message);
    }
    return outcome.result;
  }

  async listLabels(actor: MailActor, mailboxId: string): Promise<MailLabel[]> {
    const bot = await this.requireOwnedBot(actor, mailboxId);
    const rows = await this.deps.prisma.emailLabel.findMany({
      where: { spaceId: actor.spaceId, botId: bot.id },
      orderBy: { name: "asc" },
    });
    return rows.map((row) => ({
      id: row.id,
      mailboxId: row.botId,
      name: row.name,
      color: row.color,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async createLabel(
    actor: MailActor,
    input: { mailboxId: string; name: string; color?: string | null },
  ): Promise<MailLabel> {
    const bot = await this.requireOwnedBot(actor, input.mailboxId);
    const name = input.name.trim();
    if (!name || name.length > 60) {
      throw new ClientError("BAD_REQUEST", "Label name must be between 1 and 60 characters");
    }
    try {
      const row = await this.deps.prisma.emailLabel.create({
        data: {
          spaceId: actor.spaceId,
          botId: bot.id,
          name,
          color: input.color ?? null,
        },
      });
      return {
        id: row.id,
        mailboxId: row.botId,
        name: row.name,
        color: row.color,
        createdAt: row.createdAt.toISOString(),
      };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ClientError("CONFLICT", "A label with that name already exists");
      }
      throw error;
    }
  }

  async deleteLabel(
    actor: MailActor,
    input: { mailboxId: string; labelId: string },
  ): Promise<void> {
    const bot = await this.requireOwnedBot(actor, input.mailboxId);
    const deleted = await this.deps.prisma.emailLabel.deleteMany({
      where: { id: input.labelId, spaceId: actor.spaceId, botId: bot.id },
    });
    if (deleted.count === 0) {
      throw new ClientError("NOT_FOUND", "Label not found");
    }
  }

  async setThreadLabels(
    actor: MailActor,
    input: { mailboxId: string; threadId: string; labelIds: string[]; runId?: string },
  ): Promise<MailLabel[]> {
    const bot = await this.requireOwnedBot(actor, input.mailboxId);
    const uniqueLabelIds = [...new Set(input.labelIds)];

    const validLabels =
      uniqueLabelIds.length > 0
        ? await this.deps.prisma.emailLabel.findMany({
            where: {
              spaceId: actor.spaceId,
              botId: bot.id,
              id: { in: uniqueLabelIds },
            },
            orderBy: { name: "asc" },
          })
        : [];

    if (validLabels.length !== uniqueLabelIds.length) {
      throw new ClientError("BAD_REQUEST", "One or more labels do not belong to this mailbox");
    }

    await this.deps.prisma.$transaction(async (tx) => {
      // Lock all message rows in this thread so concurrent label replacements serialize cleanly.
      const lockedMessages = await tx.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`
          SELECT id FROM "bot_email_messages"
          WHERE "spaceId" = ${actor.spaceId}
            AND "botId" = ${bot.id}
            AND COALESCE("threadId", id) = ${input.threadId}
          ORDER BY id ASC
          FOR UPDATE
        `,
      );
      if (lockedMessages.length === 0) {
        throw new ClientError("NOT_FOUND", "Thread not found");
      }
      const messageIds = lockedMessages.map((m) => m.id);
      await tx.botEmailMessageLabel.deleteMany({
        where: { messageId: { in: messageIds } },
      });
      if (uniqueLabelIds.length > 0) {
        await tx.botEmailMessageLabel.createMany({
          data: messageIds.flatMap((messageId) =>
            uniqueLabelIds.map((labelId) => ({
              messageId,
              labelId,
              runId: input.runId ?? null,
            })),
          ),
          skipDuplicates: true,
        });
      }
    });

    return validLabels.map((row) => ({
      id: row.id,
      mailboxId: row.botId,
      name: row.name,
      color: row.color,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async deleteMessages(
    actor: MailActor,
    input: { mailboxId: string; messageIds: string[] },
  ): Promise<number> {
    const bot = await this.requireOwnedBot(actor, input.mailboxId);
    return deleteBotEmailMessagesCore(this.deps.prisma, bot.id, input.messageIds);
  }
}

export function botReplySender(
  original: { verified: boolean; sent: boolean; receivedAt: Date; fromAddress: string } | null,
  domain: string,
) {
  // Only a recent, authenticated incoming message authorizes a reply recipient.
  return original?.verified &&
    !original.sent &&
    original.receivedAt.getTime() >= Date.now() - 30 * 24 * 60 * 60 * 1000 &&
    original.fromAddress.split("@").at(-1)?.toLowerCase() !== domain.toLowerCase()
    ? original.fromAddress
    : undefined;
}

export function botEmailSubject(
  subjectLine: string | undefined,
  original: { subject: string } | null,
  secrets?: readonly string[],
) {
  const rawSubject =
    subjectLine?.trim() ||
    (original
      ? /^re:/i.test(original.subject)
        ? original.subject
        : `Re: ${original.subject}`
      : "");
  const redactedSubject =
    secrets && secrets.length > 0 ? redactSecrets(rawSubject, secrets) : rawSubject;
  return redactedSubject.replace(/[\r\n]+/g, " ").slice(0, BOT_EMAIL_SUBJECT_MAX_CHARS);
}
