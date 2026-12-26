import { createHash } from "node:crypto";
import type { MessagingInboundAttachment } from "@rakazo/adapter-kit";
import type { InboundEmail, RoutineBatch } from "@rakazo/adapters";
import {
  INBOUND_EMAIL_MAX_BYTES,
  ownerChatThreadId,
  readInboundEmail,
  resolveInboundThread,
  startRoutinesForEvent,
  storedRoutinesStartedBy,
} from "@rakazo/adapters";
import type { RoutineEmailSenders } from "@rakazo/contracts";
import { ATTACHMENT_MAX_COUNT } from "@rakazo/contracts";
import type { EventFieldValue, RoutineEvent } from "@rakazo/core";
import { AttachmentValidationError, sanitizeMessagingLabel } from "@rakazo/core";
import { hasValidBearerToken } from "@rakazo/core/node/secrets-guard";
import type { EmailAttachment, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  assertBotChatOpen,
  ChatMovedError,
  createRowId,
  createThreadMessageInTransaction,
  isPrivateBot,
  isUniqueViolation,
  SpaceDeletionInProgressError,
  spacePaused,
  storedEmailAttachments,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Hono } from "hono";
import { cancelBody, readBoundedBytes } from "../http/http-body.js";
import {
  formatRoutineEmailPrompt,
  ownerEmailPrompt,
} from "../messaging/inbound-delivery.prompt.js";
import type { WebhookDeps } from "../webhooks/webhook-inbound.js";
import { deliverWebhookEvent, findInboundRoutines } from "../webhooks/webhook-inbound.js";

export const INBOUND_EMAIL_PATH = "/api/v1/email/inbound";

export type EmailInboundDeps = Pick<WebhookDeps, "prisma" | "jobs" | "eventJudge"> & {
  events: WebhookDeps["events"] &
    Pick<ThreadEvents, "notify"> &
    Partial<Pick<ThreadEvents, "publishSpaceChange">>;
  domain: string;
  secret: string;
  storeAttachment?: (input: {
    spaceId: string;
    userId: string;
    botId: string;
    attachment: MessagingInboundAttachment;
    clientNonce: string;
    /** Never joins a same-name file's versions, so a stranger's file cannot become the current one. */
    standalone: boolean;
  }) => Promise<{ id: string; name: string; mimeType: string; size: number }>;
  /** Parses and authenticates the raw message; tests pass a fixed one. */
  readEmail?: (raw: Uint8Array) => Promise<InboundEmail>;
};

/** A mail as a routine's condition reads it, with the fields `ROUTINE_EVENT_FIELDS.email` names. */
function emailRoutineEvent(email: InboundEmail, from: string, address: string): RoutineEvent {
  const fields: Record<string, EventFieldValue | EventFieldValue[]> = {
    // A whole address or a whole domain, as `emailSenders` tells the owner from their domain.
    from: [address, domainOf(address)],
    subject: email.subject,
    // In-Reply-To and References both count: either says which message it answers.
    reply: email.references.length > 0,
    authenticated: email.authenticated,
    attachments: email.attachments.some((file) => !file.inline),
  };
  return {
    text: `${from}\n${email.subject}\n${email.text}`,
    field: (name) => (Object.hasOwn(fields, name) ? fields[name] : undefined),
  };
}

/**
 * A mail relay posts each message raw, once per envelope recipient, with the
 * recipient in `?to=`. Mail for a bot is saved to its inbox; anything else is
 * accepted and dropped, so the relay never retries or bounces it. Mail for a paused
 * Space is the exception: the relay keeps it and tries again once the Space resumes.
 */
export function mountEmailInboundRoute(app: Hono, deps: EmailInboundDeps) {
  app.post(INBOUND_EMAIL_PATH, async (c) => {
    if (!hasValidBearerToken(c.req.header("authorization"), deps.secret)) {
      cancelBody(c.req.raw.body);
      return c.json({ error: "Unauthorized" }, 401);
    }
    const raw = await readBoundedBytes(c.req.raw, INBOUND_EMAIL_MAX_BYTES);
    if (raw === null) return c.json({ error: "Payload too large" }, 413);
    const result = await receiveBotEmail(deps, c.req.query("to") ?? "", raw);
    // The relay keeps the message and tries again, as for any other temporary failure.
    if ("retry" in result) return c.json({ error: "Try again later" }, 503);
    return c.json(result);
  });
}

export async function receiveBotEmail(deps: EmailInboundDeps, recipient: string, raw: Uint8Array) {
  const dropped: { botId?: string; senderDomain?: string } = {};
  // Logged without addresses or content, so an owner's lost mail can be explained.
  const ignored = (reason: string) => {
    getLogger().info("inbound email dropped", { reason, ...dropped });
    return { ok: true as const, ignored: reason };
  };
  // A pause is temporary (a Space moving between servers, an operator's hold), so its mail waits
  // with the relay rather than being lost.
  const paused = () => {
    getLogger().info("inbound email deferred", { reason: "space paused", ...dropped });
    return { retry: true as const };
  };
  const target = recipientName(recipient, deps.domain);
  if (!target) return ignored("not this server's domain");

  const claimed = await deps.prisma.botEmailAddress.findUnique({
    where: { name: target },
    select: {
      bot: {
        select: {
          id: true,
          spaceId: true,
          userId: true,
          archivedAt: true,
          conversationMode: true,
          thread: { select: { id: true } },
          space: { select: { pausedAt: true } },
        },
      },
    },
  });
  const bot = claimed?.bot;
  if (!bot || bot.archivedAt || !bot.thread) return ignored("no such bot");
  // On a bot that gives each member a private chat, the owner's mail reaches their own one.
  const thread = { id: await ownerChatThreadId(deps.prisma, { ...bot, thread: bot.thread }) };
  dropped.botId = bot.id;
  if (bot.space.pausedAt) return paused();
  // A routine takes the owner's address as given: it starts only that owner's own bot, and servers
  // without email verify no one. Mail that starts the bot with no routine needs it confirmed.
  const owner = await deps.prisma.user.findUnique({
    where: { id: bot.userId },
    select: { email: true, emailVerified: true, deactivatedAt: true },
  });
  // A deactivated owner's bot takes no mail, as it takes no webhook deliveries.
  if (owner?.deactivatedAt) return ignored("owner deactivated");

  let email: InboundEmail;
  try {
    email = deps.readEmail ? await deps.readEmail(raw) : await readInboundEmail(raw);
  } catch (error) {
    getLogger().warn("inbound email was unreadable", {
      reason: error instanceof Error ? error.message : String(error),
    });
    return ignored("unreadable");
  }
  if (!email.from) return ignored("no sender");
  dropped.senderDomain = domainOf(email.from.address);
  // Saved as unverified, a message whose signature could be checked later would stay so.
  if (!email.authenticated && email.temporaryFailure) {
    getLogger().warn("inbound email signature could not be checked yet", dropped);
    return { retry: true as const };
  }

  const sender = email.from.address;
  const ownerEmail = owner?.email.trim().toLowerCase() || null;
  const named = (addresses: string[]) =>
    addresses.some((address) => recipientName(address, deps.domain) === target);
  const addressed = named(email.to) || named(email.cc);

  // Why nothing may start, before looking for a routine. A routine reads the mail as outside data,
  // so it needs a real sender but not signed recipients, which some mail services never sign.
  const ineligible = email.automated
    ? "automated"
    : !email.senderAuthenticated
      ? "unauthenticated"
      : domainOf(sender) === deps.domain
        ? "from a bot"
        : // A signed message replayed to the bot does not name it; BCC does not either.
          !addressed
          ? "not addressed to this bot"
          : null;
  // The owner's words are instructions, so they need more: recipients a forwarder could not have
  // edited, and a person behind them, which a mailbox rule's forward does not have.
  const notOwnerWords =
    ineligible ??
    (email.autoGenerated ? "automated" : !email.authenticated ? "unauthenticated" : null);
  const allowed: RoutineEmailSenders[] =
    ineligible || ownerEmail === null
      ? []
      : sender === ownerEmail
        ? ["owner", "domain"]
        : domainOf(sender) === domainOf(ownerEmail)
          ? ["domain"]
          : [];
  // Filtered in the query, so routines this sender cannot start never crowd out ones it can.
  const candidates = async () =>
    allowed.length
      ? await findInboundRoutines(
          deps.prisma,
          { bot, threadId: thread.id },
          { emailSenders: { in: allowed } },
        )
      : [];
  // A routine that asks for certain words starts only on mail that has them: narrowed before the
  // cap for the same reason.
  const event = emailRoutineEvent(email, `${email.from.name} <${sender}>`, sender);
  const matching = (rows: Awaited<ReturnType<typeof candidates>>) =>
    storedRoutinesStartedBy(rows, "email", event);
  const waiting = await candidates();
  // Without a routine, the owner's own mail to the bot starts it, as a chat message would: only
  // from an address they confirmed, and only sent to the bot, not copied on mail for someone else.
  const ownerMessage =
    waiting.length === 0 &&
    !notOwnerWords &&
    sender === ownerEmail &&
    owner?.emailVerified === true &&
    named(email.to);

  // Every message is saved, whoever sent it: sign-up codes and receipts come from strangers. The
  // daily cap stops only a flood of mail that starts nothing, never mail that starts the bot.
  // A signed message replayed or BCC'd to the bot is real mail, but not mail for this bot: its
  // codes and links could be someone else's, so it is saved as unverified.
  const from = email.from;
  const save = async (starts: boolean) => {
    const saved = await saveToInbox(deps, bot, email, from, {
      recipient,
      capped: !starts,
      verified: email.authenticated && addressed,
      keepFiles: starts || (email.authenticated && addressed),
      // Only mail that starts the bot and was provably written to it may add versions of the
      // owner's files: a readdressed copy could be an old one, and a rule's forward carries
      // whatever a stranger attached.
      standalone: !starts || !email.authenticated || email.autoGenerated,
    });
    if (saved?.created && deps.events.publishSpaceChange) {
      await bestEffort(
        "publish mail space change",
        deps.events.publishSpaceChange(bot.spaceId, "mail"),
      );
    }
    return saved;
  };

  let saved: Awaited<ReturnType<typeof save>> | undefined;
  const start = async (batch: Pick<RoutineBatch<(typeof waiting)[number]>, "routines">) => {
    // Reading the mail takes a while; a pause that landed meanwhile still defers it.
    if (await spacePaused(deps.prisma, bot.spaceId)) return paused();
    saved ??= await save(true);
    if (!saved) return ignored("inbox full");
    const artifacts = saved.files.flatMap((file) =>
      file.artifactId
        ? [{ id: file.artifactId, name: file.name, mimeType: file.mimeType, size: file.size }]
        : [],
    );
    const unavailable = saved.files
      .filter((file) => !file.artifactId)
      .map((file) => `[file: ${sanitizeMessagingLabel(file.name)} (unavailable)]`);
    const payload = {
      id: saved.id,
      ...emailPayload(
        email,
        from,
        artifacts.map(({ name, mimeType, size }) => ({ name, mimeType, size })),
      ),
      ...(unavailable.length ? { unavailable: listed(unavailable) } : {}),
    };
    return deliverWebhookEvent(
      deps,
      {
        bot: { id: bot.id, spaceId: bot.spaceId, userId: bot.userId },
        threadId: thread.id,
        memberUserId: isPrivateBot(bot) ? bot.userId : null,
      },
      {
        idempotencyKey: email.key,
        ...batch,
        prompt: batch.routines.length
          ? formatRoutineEmailPrompt(payload)
          : ownerEmailPrompt(payload),
        attachmentBlocks: artifacts.map(({ id, name, mimeType, size }) => ({
          kind: "file",
          artifactId: id,
          name,
          mimeType,
          size,
        })),
        source: "email",
        ownerChat: true,
      },
    ).catch((error: unknown) => {
      if (error instanceof SpaceDeletionInProgressError) return ignored("space being deleted");
      throw error;
    });
  };
  if (ownerMessage) return start({ routines: [] });

  const outcome = await startRoutinesForEvent(deps, {
    bot,
    event: {
      source: "email",
      key: email.key,
      payload: emailPayload(
        email,
        from,
        email.attachments.map((file) => ({
          name: file.name.slice(0, HEADER_MAX_CHARS),
          mimeType: file.mimeType,
          size: file.bytes.byteLength,
          ...(file.inline ? { embedded: true } : {}),
        })),
      ),
    },
    routines: { matched: matching(waiting), again: async () => matching(await candidates()) },
    start,
  });
  const held = outcome.started.find((result) => "retry" in result);
  if (held) return held;
  if (outcome.paused) return paused();
  const [first] = outcome.started;
  if (first) return first;

  if (await spacePaused(deps.prisma, bot.spaceId)) return paused();
  if (!(await save(false))) return ignored("inbox full");
  // Mail a routine was waiting for, but without what it asks for: it starts nothing at all, or a
  // mailbox rule that forwards everything would still start the bot on every message.
  const unfit = waiting.length > 0;
  // BCC'd mail never starts anything whatever its signature, so it never earns a note either.
  // Neither does mail that only lacked what a routine asks for: its signature kept nothing from
  // starting.
  if (!unfit && !email.authenticated && sender === ownerEmail && addressed) {
    await noteUnverifiedOwnerMail(
      deps,
      { id: bot.id, spaceId: bot.spaceId, threadId: thread.id },
      target,
    );
  }
  const reason = unfit
    ? "no routine words"
    : ((sender === ownerEmail ? notOwnerWords : ineligible) ?? "sender not allowed");
  getLogger().info("inbound email saved without a run", {
    reason,
    ...(email.unauthenticatedReason ? { unauthenticatedReason: email.unauthenticatedReason } : {}),
    ...dropped,
  });
  return { ok: true as const, saved: true, skipped: reason };
}

/** An email as a run reads it, and as the check of a routine's description does. */
function emailPayload<File>(
  email: InboundEmail,
  from: NonNullable<InboundEmail["from"]>,
  files: File[],
) {
  const name = from.name.slice(0, HEADER_MAX_CHARS);
  return {
    from: name ? `${name} <${from.address}>` : from.address,
    to: listed(email.to),
    ...(email.cc.length ? { cc: listed(email.cc) } : {}),
    subject: email.subject.slice(0, HEADER_MAX_CHARS),
    ...(email.date ? { date: email.date } : {}),
    text: email.modelText,
    ...(files.length ? { files: listed(files) } : {}),
  };
}

/** Messages one bot saves per day; past it, a flood of mail stops being stored. */
export const INBOX_DAILY_LIMIT = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const LIST_STORED_MAX = 100;

/** A file of a saved email: kept as an artifact, or named only because it was refused. */
type InboxFile = EmailAttachment;

/** Save the message to the bot's inbox once, or find it saved; null when the inbox is full. */
async function saveToInbox(
  deps: EmailInboundDeps,
  bot: { id: string; spaceId: string; userId: string },
  email: InboundEmail,
  from: NonNullable<InboundEmail["from"]>,
  options: {
    recipient: string;
    capped: boolean;
    verified: boolean;
    keepFiles: boolean;
    standalone: boolean;
  },
): Promise<{ id: string; files: InboxFile[]; created: boolean } | null> {
  const where = { botId_key: { botId: bot.id, key: email.key } };
  const select = {
    id: true,
    attachments: true,
    fromAddress: true,
    fromName: true,
    subject: true,
    text: true,
  } as const;
  type Saved = { id: string; attachments: unknown } & Record<
    "fromAddress" | "fromName" | "subject" | "text",
    string
  >;
  const found = await deps.prisma.botEmailMessage.findUnique({ where, select });
  // A copy that did not name the bot is saved without its files; one that has earned them adds them.
  const saved = async (row: Saved, stored?: InboxFile[]) => {
    // A copy that has earned the whole body replaces the cut one an earlier copy saved. The
    // searched fields are sealed and indexed together, so they are written together.
    if (
      options.keepFiles &&
      email.wholeText !== row.text &&
      (row.text === email.text ||
        (email.previousText !== undefined && row.text === email.previousText))
    ) {
      await deps.prisma.botEmailMessage.update({
        where: { id: row.id },
        data: {
          fromAddress: row.fromAddress,
          fromName: row.fromName,
          subject: row.subject,
          text: email.wholeText,
        },
      });
    }
    const files = storedEmailAttachments(row);
    // Inline-only mail can have a saved empty list. An unreadable list cannot be replaced.
    const emptyList = Array.isArray(row.attachments) && row.attachments.length === 0;
    if (
      !options.keepFiles ||
      !email.attachments.length ||
      (!files.length && !emptyList) ||
      files.some((file) => file.artifactId)
    ) {
      return { id: row.id, files, created: false };
    }
    const kept = stored ?? (await storeAttachments(deps, bot, email, options.standalone));
    // Only a kept file is worth writing, so a copy whose files were refused never undoes another's.
    if (kept.some((file) => file.artifactId)) {
      await deps.prisma.botEmailMessage.update({ where, data: { attachments: kept } });
    }
    return { id: row.id, files: kept, created: false };
  };
  if (found) return saved(found);
  if (options.capped) {
    const recent = await deps.prisma.botEmailMessage.count({
      where: { botId: bot.id, sent: false, receivedAt: { gte: new Date(Date.now() - DAY_MS) } },
    });
    if (recent >= INBOX_DAILY_LIMIT) return null;
  }

  // Files cost the owner storage, so only a sender who proved their address gets them kept.
  const files = options.keepFiles
    ? await storeAttachments(deps, bot, email, options.standalone)
    : email.attachments
        .filter((file) => !file.inline)
        .map((file) => ({ name: file.name.slice(0, HEADER_MAX_CHARS) }));
  const rowId = createRowId();
  try {
    const row = await deps.prisma.$transaction(async (tx) => {
      const resolvedThreadId = await resolveInboundThread(tx, {
        botId: bot.id,
        messageId: email.messageId,
        references: email.references,
        recipient: options.recipient,
        to: email.to,
        cc: email.cc,
        domain: deps.domain,
      });
      const threadId = resolvedThreadId ?? rowId;
      return tx.botEmailMessage.create({
        data: {
          id: rowId,
          spaceId: bot.spaceId,
          botId: bot.id,
          key: email.key,
          messageId: email.messageId,
          threadId,
          references: email.references,
          fromAddress: from.address,
          fromName: from.name.slice(0, HEADER_MAX_CHARS),
          verified: options.verified,
          to: email.to.slice(0, LIST_STORED_MAX),
          cc: email.cc.slice(0, LIST_STORED_MAX),
          subject: email.subject.slice(0, HEADER_MAX_CHARS),
          // Storage the owner pays for, as files are: kept whole for the same senders.
          text: options.keepFiles ? email.wholeText : email.text,
          attachments: files,
        },
        select,
      });
    });
    return { id: row.id, files, created: true };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // Another delivery of the same message saved it first; its files have the same nonces.
    return saved(await deps.prisma.botEmailMessage.findUniqueOrThrow({ where, select }), files);
  }
}

async function storeAttachments(
  deps: EmailInboundDeps,
  bot: { id: string; spaceId: string; userId: string },
  email: InboundEmail,
  standalone: boolean,
): Promise<InboxFile[]> {
  const keyHash = createHash("sha256").update(email.key).digest("base64url");
  const files: InboxFile[] = [];
  let kept = 0;
  // Retain the original index for storage nonces while giving explicit files first use of slots.
  const ordered = Array.from(email.attachments.entries()).sort(
    ([, left], [, right]) => Number(Boolean(left.inline)) - Number(Boolean(right.inline)),
  );
  for (const [index, file] of ordered) {
    const name = file.name.slice(0, HEADER_MAX_CHARS);
    // Counts what was kept, so a refused file never takes one of the slots.
    if (!deps.storeAttachment || kept >= ATTACHMENT_MAX_COUNT) {
      if (!file.inline) files.push({ name });
      continue;
    }
    try {
      const stored = await deps.storeAttachment({
        spaceId: bot.spaceId,
        userId: bot.userId,
        botId: bot.id,
        attachment: {
          name: file.name,
          mimeType: file.mimeType,
          size: file.bytes.byteLength,
          fetch: async () => file.bytes,
        },
        clientNonce: `email-attachment:${bot.id}:${keyHash}:${index}`,
        standalone: standalone || file.inline === true,
      });
      kept += 1;
      files.push({
        artifactId: stored.id,
        name: stored.name,
        mimeType: stored.mimeType,
        size: stored.size,
      });
    } catch (error) {
      // A storage or database failure is temporary: fail the request so the relay retries.
      // Files already stored are found again by their nonces, never stored twice.
      if (!(error instanceof AttachmentValidationError)) throw error;
      if (file.inline) continue;
      getLogger().warn("email attachment was not stored", {
        reason: error instanceof Error ? error.message : String(error),
      });
      files.push({ name });
    }
  }
  return files;
}

/** How often the owner hears that their own mail could not be verified. */
const UNVERIFIED_NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Mail that claims the owner's address but fails the signature check is usually the owner's own,
 * from a mail domain that does not sign as itself. Say so in the bot's chat, at most once a day,
 * without any of the message: it may be forged.
 */
async function noteUnverifiedOwnerMail(
  deps: EmailInboundDeps,
  bot: { id: string; spaceId: string; threadId: string },
  name: string,
) {
  const due = new Date(Date.now() - UNVERIFIED_NOTICE_INTERVAL_MS);
  const blocks = [{ kind: "meta" as const, text: UNVERIFIED_OWNER_MAIL_NOTE }];
  // The claim and the note commit together: instances receiving copies at once post one note,
  // and a note that fails to save, or whose chat the bot's mode just hid, leaves the day's slot
  // free for the next message.
  const seq = await deps.prisma
    .$transaction(async (tx) => {
      const claimed = await tx.botEmailAddress.updateMany({
        where: {
          name,
          botId: bot.id,
          OR: [{ unverifiedNoticeAt: null }, { unverifiedNoticeAt: { lt: due } }],
        },
        data: { unverifiedNoticeAt: new Date() },
      });
      if (claimed.count !== 1) return undefined;
      const message = await createThreadMessageInTransaction(tx, {
        threadId: bot.threadId,
        botId: bot.id,
        role: "system",
        blocks,
        // The owner should see it even while away from the bot's chat.
        markUnread: true,
      });
      await assertBotChatOpen(tx, bot.threadId);
      const event = await appendEventInTransaction(tx, {
        spaceId: bot.spaceId,
        threadId: bot.threadId,
        botId: bot.id,
        type: "thread.message.created",
        payload: { messageId: message.id, role: "system", blocks },
      });
      return event.seq;
    })
    .catch((error: unknown) => {
      if (error instanceof ChatMovedError) return undefined;
      throw error;
    });
  if (seq !== undefined) await deps.events.notify(bot.threadId, seq);
}

const UNVERIFIED_OWNER_MAIL_NOTE =
  "An email from your address couldn't be verified, so it wasn't acted on.";

/** Longest subject or sender name the bot sees; only the body has its own, larger cap. */
const HEADER_MAX_CHARS = 500;
const LIST_MAX_ENTRIES = 50;

/** A long recipient or file list, cut so it cannot crowd out the email itself. */
function listed<Item>(items: Item[]): (Item | string)[] {
  return items.length > LIST_MAX_ENTRIES
    ? [...items.slice(0, LIST_MAX_ENTRIES), `[${items.length - LIST_MAX_ENTRIES} more]`]
    : items;
}

/** The bot name an address on this domain reaches; a +tag reaches the same bot. */
function recipientName(address: string, domain: string): string | null {
  const at = address.lastIndexOf("@");
  if (
    at <= 0 ||
    address
      .slice(at + 1)
      .trim()
      .toLowerCase() !== domain
  )
    return null;
  // An unencoded "+" in ?to= arrives as a space; addresses never contain one.
  return address.slice(0, at).trim().toLowerCase().split(/[+ ]/)[0] || null;
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1);
}
