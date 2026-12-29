import { botSettingsLock } from "../bots/bot-locks.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import {
  currentDbContext,
  runAsSystem,
  runAsSystemInTransaction,
} from "../database/row-security.js";
import {
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "../database/transaction-retry.js";
import { resolveMarkReadAdvance } from "./read-advance.js";
import { hasVisibleMessageAfter } from "./visible-messages.js";

/**
 * Each member of a Space has their own state for each chat there (`thread_reads`): how far they
 * have read, and any snooze or mute. A chat with no row for someone is caught up, not snoozed,
 * and muted only when it is a bot's chat with its notifications off.
 */

export type Reader = { threadId: string; spaceId: string; userId: string };

/** One person's own state on a thread, as `readStateFor` selects it. */
export type ThreadReadState = {
  unread: boolean;
  snoozedUntil: Date | null;
  muted: boolean | null;
};

/** Selects one person's own state on a thread, for `unreadFor`, `snoozedUntilFor` and `mutedFor`. */
export function readStateFor(userId: string) {
  return {
    where: { userId },
    select: { unread: true, snoozedUntil: true, muted: true },
  } as const;
}

export function unreadFor(thread: { reads: Array<{ unread: boolean }> }): boolean {
  return thread.reads[0]?.unread ?? false;
}

export function snoozedUntilFor(thread: {
  reads: Array<{ snoozedUntil: Date | null }>;
}): string | null {
  return thread.reads[0]?.snoozedUntil?.toISOString() ?? null;
}

/**
 * Muted for anyone who never muted or unmuted the chat: a bot's own chat follows the bot's own
 * notification setting, so a chat that was silent stays silent. A group, whatever bot answers in
 * it, is never muted until someone chooses.
 */
export function chatMutedByDefault(
  bot?: { notifyOnFinish: boolean } | null,
  groupId?: string | null,
): boolean {
  return !groupId && bot ? !bot.notifyOnFinish : false;
}

/**
 * Whether the person whose run it is hears its question, takeover or failure: even in a chat they
 * muted, since only they can answer. Until they mute or unmute the chat themselves, a chat muted
 * by default stays as silent as it always was.
 */
export function ownerHearsChat(
  muted: boolean | null | undefined,
  mutedByDefault: boolean,
): boolean {
  return (muted ?? null) !== null || !mutedByDefault;
}

/**
 * Whether the person whose run it is hears its question, takeover or failure: an explicit choice
 * wins, a routine that opted in speaks on a silent bot, and one that opted out stays quiet.
 */
export function runAttentionHears(input: {
  muted: boolean | null | undefined;
  mutedByDefault: boolean;
  routineNotify?: boolean | null;
}): boolean {
  if (input.routineNotify === false) return false;
  return ownerHearsChat(
    input.muted,
    input.routineNotify === null || input.routineNotify === undefined
      ? input.mutedByDefault
      : false,
  );
}

/** Whether this person muted the chat, its default deciding until they choose. */
export function mutedFor(
  thread: { groupId?: string | null; reads: Array<{ muted: boolean | null }> },
  bot?: { notifyOnFinish: boolean } | null,
): boolean {
  return thread.reads[0]?.muted ?? chatMutedByDefault(bot, thread.groupId);
}

/**
 * A sender can advance their own read position under normal tenant permissions.
 * Only enter a system scope when the message actually has other recipients.
 * The caller already holds the thread lock, so the sequence and recipient check
 * use a snapshot taken after any preceding writer committed.
 */
export async function advanceSenderRead(
  tx: Prisma.TransactionClient,
  threadId: string,
  authorUserId: string,
) {
  const actor = currentDbContext();
  if (actor?.kind !== "tenant" || actor.userId !== authorUserId) return;
  const [thread] = await tx.$queryRaw<
    Array<{ nextMessageSeq: number; spaceId: string; others: boolean }>
  >`
    WITH advanced AS (
      UPDATE threads SET "nextMessageSeq" = "nextMessageSeq" + 1
      WHERE id = ${threadId} AND "spaceId" = ${actor.spaceId}
      RETURNING "nextMessageSeq", "spaceId", "memberUserId"
    ), writer AS (
      UPDATE thread_reads SET unread = false,
        "lastReadSeq" = GREATEST("lastReadSeq", advanced."nextMessageSeq" - 1)
      FROM advanced WHERE "threadId" = ${threadId} AND "userId" = ${authorUserId}
    )
    SELECT "nextMessageSeq", "spaceId", EXISTS (
      SELECT 1 FROM space_members m WHERE m."spaceId" = advanced."spaceId"
        AND m."userId" <> ${authorUserId}
        AND (advanced."memberUserId" IS NULL OR advanced."memberUserId" = m."userId")
    ) AS others FROM advanced`;
  if (!thread) throw new Error("Thread not found");
  return thread;
}

/** Both updates belong to the same message and share one transaction-local permission scope. */
export async function updateMessageReads(
  tx: Prisma.TransactionClient,
  input: {
    threadId: string;
    spaceId: string;
    seq: number;
    authorUserId?: string;
    markUnread: boolean;
    markAuthorRead: boolean;
  },
) {
  if (!input.markUnread && !input.markAuthorRead) return;
  await runAsSystemInTransaction(tx, "update read positions for a new message", async () => {
    // The two writes touch disjoint users. Existing author rows advance but are never created.
    const author =
      input.markAuthorRead && input.authorUserId !== undefined
        ? Prisma.sql`UPDATE thread_reads
      SET unread = false, "lastReadSeq" = GREATEST("lastReadSeq", ${input.seq}::int)
      WHERE "threadId" = ${input.threadId} AND "userId" = ${input.authorUserId}`
        : undefined;
    if (!input.markUnread) {
      if (author) await tx.$executeRaw(author);
      return;
    }
    const recipients = Prisma.sql`INSERT INTO thread_reads ("threadId", "userId", "spaceId", unread, "lastReadSeq")
      SELECT ${input.threadId}, m."userId", m."spaceId", true, ${input.seq - 1}::int
      FROM space_members m
      LEFT JOIN threads t ON t.id = ${input.threadId}
      WHERE m."spaceId" = ${input.spaceId} AND m."userId" <> ${input.authorUserId ?? ""}
        AND (t."memberUserId" IS NULL OR t."memberUserId" = m."userId")
      ON CONFLICT ("threadId", "userId") DO UPDATE SET unread = true`;
    await tx.$executeRaw(
      author ? Prisma.sql`WITH writer AS (${author}) ${recipients}` : recipients,
    );
  });
}

/**
 * A cleared chat has nothing left to read, for anyone. Snoozes and mutes stay, with their read
 * position moved to the clear point so it never points into deleted history.
 */
export async function clearThreadReads(
  tx: Prisma.TransactionClient,
  threadId: string,
  nextMessageSeq: number,
) {
  await runAsSystemInTransaction(
    tx,
    "clear every member's read state for a cleared chat",
    async () => {
      await tx.threadRead.deleteMany({ where: { threadId, snoozedUntil: null, muted: null } });
      await tx.threadRead.updateMany({
        where: { threadId },
        data: { unread: false, lastReadSeq: nextMessageSeq - 1 },
      });
    },
  );
}

/**
 * Marks the chat read up to the client's displayed sequence (or the latest
 * message when no cap is given) for one person. Returns the remaining unread flag and the
 * previous read position for the "New" divider. The thread row is held so
 * a message cannot land between reading the latest seq and writing it.
 *
 * `displayedSeq` caps the advance so a cached transcript behind the server cannot
 * acknowledge messages the user has not seen yet (rakazo#8449). When the cap is
 * behind a visible message the unread flag is retained.
 */
export function markThreadReadFor(
  prisma: PrismaClient,
  reader: Reader,
  options: { displayedSeq?: number } = {},
) {
  const { threadId, userId } = reader;
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const thread = await lockThread(tx, reader);
      if (!thread) return { unreadAfterSeq: null };
      const latestSeq = thread.nextMessageSeq - 1;
      // Held until commit, so a Mark as Unread from another tab lands before or after, not lost.
      const [read] = await tx.$queryRaw<
        Array<{ unread: boolean; lastReadSeq: number; woke: boolean }>
      >`
        SELECT unread, "lastReadSeq", "snoozedUntil" <= now() AS woke FROM thread_reads
        WHERE "threadId" = ${threadId} AND "userId" = ${userId}
        FOR UPDATE`;
      // The transcript omits internal steps. A client can never acknowledge those by sequence.
      let displayedSeq = options.displayedSeq;
      if (
        read?.unread &&
        displayedSeq !== undefined &&
        displayedSeq < latestSeq &&
        !(await hasVisibleMessageAfter(tx, threadId, displayedSeq))
      ) {
        displayedSeq = latestSeq;
      }
      const advance = resolveMarkReadAdvance({
        latestSeq,
        read: read ? { unread: read.unread, woke: read.woke, lastReadSeq: read.lastReadSeq } : null,
        displayedSeq,
      });
      const result = {
        unreadAfterSeq: advance.unreadAfterSeq,
        unread: !!read?.unread && !advance.clearUnread,
      };
      if (advance.noop) return result;
      await tx.threadRead.update({
        where: { threadId_userId: { threadId, userId } },
        // A partial acknowledgement advances the cursor but keeps the unread flag set so the
        // unseen newer messages still surface. A full read clears it; a snooze wake ends snooze.
        data: {
          lastReadSeq: advance.seq,
          ...(advance.clearUnread ? { unread: false } : {}),
          ...(read?.woke ? { snoozedUntil: null } : {}),
        },
      });
      return result;
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
}

/** Holds the thread as markThreadReadFor does: a clear waits, and its seq is the latest. */
async function lockThread(tx: Prisma.TransactionClient, reader: Reader) {
  const [thread] = await tx.$queryRaw<Array<{ nextMessageSeq: number }>>`
    SELECT "nextMessageSeq" FROM threads
    WHERE id = ${reader.threadId} AND "spaceId" = ${reader.spaceId}
    FOR SHARE`;
  return thread;
}

/**
 * Marks the chat unread for one person from one of its messages: the divider goes above it.
 * False when the message is gone, such as after the chat was cleared.
 */
export function markThreadUnreadFromFor(
  prisma: PrismaClient,
  reader: Reader,
  messageId: string,
): Promise<boolean> {
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      if (!(await lockThread(tx, reader))) return false;
      const message = await tx.message.findFirst({
        where: { id: messageId, threadId: reader.threadId },
        select: { seq: true },
      });
      if (!message) return false;
      const state = { unread: true, lastReadSeq: message.seq - 1 };
      await tx.threadRead.upsert({
        where: { threadId_userId: { threadId: reader.threadId, userId: reader.userId } },
        create: { ...reader, ...state },
        update: state,
      });
      return true;
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
}

/** Mark as Read or Unread from the chat list, without moving where the divider goes. */
export async function setThreadUnreadFor(prisma: PrismaClient, reader: Reader, unread: boolean) {
  if (!unread) {
    await prisma.threadRead.updateMany({
      where: { threadId: reader.threadId, userId: reader.userId, unread: true },
      data: { unread: false },
    });
    return;
  }
  await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const thread = await lockThread(tx, reader);
      if (!thread) return;
      await tx.threadRead.upsert({
        where: { threadId_userId: { threadId: reader.threadId, userId: reader.userId } },
        // Someone with no read state had read it all.
        create: { ...reader, unread: true, lastReadSeq: thread.nextMessageSeq - 1 },
        update: { unread: true },
      });
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
}

/** Snoozes the chat for one person until `until`, or wakes it with null. */
export async function setThreadSnoozeFor(prisma: PrismaClient, reader: Reader, until: Date | null) {
  if (!until) {
    await prisma.threadRead.updateMany({
      where: { threadId: reader.threadId, userId: reader.userId },
      data: { snoozedUntil: null },
    });
    return;
  }
  await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const thread = await lockThread(tx, reader);
      if (!thread) return;
      await tx.threadRead.upsert({
        where: { threadId_userId: { threadId: reader.threadId, userId: reader.userId } },
        // Someone with no read state had read it all.
        create: { ...reader, lastReadSeq: thread.nextMessageSeq - 1, snoozedUntil: until },
        update: { snoozedUntil: until },
      });
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
}

/**
 * Mutes the chat for one person, or unmutes it. Choosing what is already in effect records no
 * choice: a chat silent by default stays that silent, where a recorded mute would let its owner's
 * urgent alerts through.
 */
export async function setThreadMuteFor(
  prisma: PrismaClient,
  reader: Reader,
  muted: boolean,
  /** A restored preference is recorded even when it matches the chat's default. */
  options: { record?: boolean } = {},
) {
  if (options.record) {
    await upsertOwnState(prisma, reader, { muted });
    return;
  }
  await upsertOwnState(prisma, reader, { muted }, async (tx) => {
    const current = await tx.thread.findUnique({
      where: { id: reader.threadId },
      select: {
        groupId: true,
        bot: { select: { notifyOnFinish: true } },
        memberBot: { select: { notifyOnFinish: true } },
        reads: { where: { userId: reader.userId }, select: { muted: true } },
      },
    });
    // A member's private chat follows its own bot, not the shared one.
    return !current || mutedFor(current, current.memberBot ?? current.bot) === muted;
  });
}

async function upsertOwnState(
  prisma: PrismaClient,
  reader: Reader,
  state: { muted?: boolean },
  /** Read under this person's lock on the chat, so an overlapping choice can't go stale. */
  unchanged?: (tx: Prisma.TransactionClient) => Promise<boolean>,
) {
  await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const thread = await lockThread(tx, reader);
      if (!thread) return;
      // One choice at a time per person and chat: their row may not exist yet to lock.
      await tx.$queryRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${`thread-read:${reader.threadId}:${reader.userId}`}, 0))::text AS "lock"`;
      if (unchanged && (await unchanged(tx))) return;
      await upsertReadStateIn(tx, reader, state, thread);
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
}

/** Writes a member's own state for a chat inside a transaction that already holds its lock. */
export async function upsertReadStateIn(
  tx: Prisma.TransactionClient,
  reader: Reader,
  state: { muted?: boolean },
  thread: { nextMessageSeq: number },
) {
  await tx.threadRead.upsert({
    where: { threadId_userId: { threadId: reader.threadId, userId: reader.userId } },
    // Someone with no read state had read it all.
    create: { ...reader, lastReadSeq: thread.nextMessageSeq - 1, ...state },
    update: state,
  });
}

/** What each of `userIds` set for a chat that holds its news back from them. */
type ChatHold = { snoozed: boolean; muted: boolean | null };

/**
 * Each of `userIds` who snoozed, muted or unmuted the chat; anyone missing never chose any of it.
 * Snoozes count only while they last.
 */
export async function chatHoldsFor(
  prisma: PrismaClient,
  threadId: string,
  userIds: readonly string[],
  /**
   * A bot's own chat, whose mute also covers its connected conversations. A private bot has one
   * per member, so a map keyed by user stands in for a single thread.
   */
  fallbackThreadId?: string | ReadonlyMap<string, string>,
): Promise<Map<string, ChatHold>> {
  if (userIds.length === 0) return new Map();
  const now = new Date();
  const fallbackFor = (userId: string) =>
    typeof fallbackThreadId === "string" ? fallbackThreadId : fallbackThreadId?.get(userId);
  const threadIds = [
    ...new Set([
      threadId,
      ...(typeof fallbackThreadId === "string"
        ? [fallbackThreadId]
        : (fallbackThreadId?.values() ?? [])),
    ]),
  ];
  const rows = await runAsSystem("find who snoozed or muted a chat", () =>
    prisma.threadRead.findMany({
      where: {
        threadId: { in: threadIds },
        userId: { in: [...userIds] },
        OR: [{ snoozedUntil: { gt: now } }, { muted: { not: null } }],
      },
      select: { threadId: true, userId: true, snoozedUntil: true, muted: true },
    }),
  );
  // This chat's own choice wins; the bot's chat stands in for a conversation without one.
  const holds = new Map<string, ChatHold>();
  for (const row of rows.filter((candidate) => candidate.threadId === threadId))
    holds.set(row.userId, {
      snoozed: row.snoozedUntil !== null && row.snoozedUntil > now,
      muted: row.muted,
    });
  // Only the mute carries over, and only where this chat has no choice of its own: a snooze
  // belongs to the chat it was set on, and must not hide the bot chat's mute.
  for (const row of rows.filter((candidate) => candidate.threadId !== threadId)) {
    if (row.threadId !== fallbackFor(row.userId)) continue;
    const hold = holds.get(row.userId);
    if (!hold) holds.set(row.userId, { snoozed: false, muted: row.muted });
    else if (hold.muted === null) hold.muted = row.muted;
  }
  return holds;
}

/**
 * The chat a person hears a bot in: their own private chat when the bot has one, else the bot's
 * shared chat.
 */
export async function botChatThreadId(
  prisma: Pick<PrismaClient, "bot" | "thread">,
  botId: string,
  userId: string,
): Promise<string | undefined> {
  // A private bot's chat for this member; a shared bot's chat is the bot's own.
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    select: { conversationMode: true },
  });
  if (bot?.conversationMode === "private") {
    const member = await prisma.thread.findUnique({
      where: { memberBotId_memberUserId: { memberBotId: botId, memberUserId: userId } },
      select: { id: true },
    });
    if (member) return member.id;
  }
  const shared = await prisma.thread.findUnique({ where: { botId }, select: { id: true } });
  return shared?.id;
}

/** The mute write a save should record, or undefined when it repeats the caller's choice. */
export async function ownNotifyChangeFor(
  prisma: Pick<PrismaClient, "bot" | "thread" | "threadRead">,
  input: { botId: string; userId: string },
  bot: { notifyOnFinish: boolean },
  notify: boolean,
): Promise<{ userId: string; notify: boolean } | undefined> {
  return notify === !(await botChatMutedFor(prisma, input, bot))
    ? undefined
    : { userId: input.userId, notify };
}

/** Whether this person muted a bot's own chat, its own setting deciding until they choose. */
export async function botChatMutedFor(
  prisma: Pick<PrismaClient, "bot" | "thread" | "threadRead">,
  input: { botId: string; userId: string },
  bot: { notifyOnFinish: boolean },
): Promise<boolean> {
  const threadId = await botChatThreadId(prisma, input.botId, input.userId);
  if (!threadId) return mutedFor({ reads: [] }, bot);
  const read = await prisma.threadRead.findFirst({
    where: { threadId, userId: input.userId },
    select: { muted: true },
  });
  return mutedFor({ reads: read ? [read] : [] }, bot);
}

/** The bot with `notifyOnFinish` as this person has it: on unless they muted its chat. */
export async function botAsSeenBy<Bot extends { notifyOnFinish: boolean }>(
  prisma: PrismaClient,
  input: { botId: string; userId: string },
  bot: Bot,
): Promise<Bot> {
  return { ...bot, notifyOnFinish: !(await botChatMutedFor(prisma, input, bot)) };
}

async function ensureOwnMemberChat(
  prisma: Pick<PrismaClient, "thread">,
  input: { botId: string; spaceId: string; userId: string },
): Promise<string | undefined> {
  const where = {
    memberBotId_memberUserId: { memberBotId: input.botId, memberUserId: input.userId },
  };
  const existing = await prisma.thread.findUnique({ where, select: { id: true } });
  if (existing) return existing.id;
  await prisma.thread.createMany({
    data: [
      {
        spaceId: input.spaceId,
        memberBotId: input.botId,
        memberUserId: input.userId,
        userId: input.userId,
      },
    ],
    skipDuplicates: true,
  });
  return (await prisma.thread.findUnique({ where, select: { id: true } }))?.id;
}

/**
 * A bot's `notifyOnFinish` as API callers and agents still set it: the caller's own mute of the
 * bot's chat. False when the bot has no chat to mute, such as after a concurrent delete.
 */
export async function setBotNotifyFor(
  prisma: PrismaClient,
  input: { botId: string; spaceId: string; userId: string },
  notify: boolean,
  /** A restored preference is recorded even when it matches the chat's default. */
  options: { record?: boolean } = {},
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    // A mode switch takes the same lock, so the chat chosen here cannot be hidden before the
    // write that follows.
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${botSettingsLock(input.botId)}, 0))::text AS "lock"`;
    const bot = await tx.bot.findUnique({
      where: { id: input.botId },
      select: { conversationMode: true },
    });
    if (!bot) return false;
    // A private bot's mute belongs on the caller's own chat, which the write creates if the
    // caller has not opened the bot yet; the shared chat would leave it unset for that chat.
    const threadId =
      bot.conversationMode === "private"
        ? await ensureOwnMemberChat(tx, input)
        : await botChatThreadId(tx, input.botId, input.userId);
    if (!threadId) return false;
    const [thread] = await tx.$queryRaw<Array<{ nextMessageSeq: number }>>`
      SELECT "nextMessageSeq" FROM threads
      WHERE id = ${threadId} AND "spaceId" = ${input.spaceId}
      FOR SHARE`;
    if (!thread) return false;
    const current = await tx.thread.findUnique({
      where: { id: threadId },
      select: {
        groupId: true,
        bot: { select: { notifyOnFinish: true } },
        memberBot: { select: { notifyOnFinish: true } },
        reads: { where: { userId: input.userId }, select: { muted: true } },
      },
    });
    const muted = !notify;
    // An unchanged choice stays implicit, so the member still follows the bot's own switch.
    if (!options.record && current && mutedFor(current, current.memberBot ?? current.bot) === muted)
      return true;
    await upsertReadStateIn(
      tx,
      { threadId, spaceId: input.spaceId, userId: input.userId },
      { muted },
      { nextMessageSeq: thread.nextMessageSeq },
    );
    return true;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}
