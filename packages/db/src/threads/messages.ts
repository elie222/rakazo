import type { MessageAuthor, MessageBlock, ToolHistory } from "@rakazo/contracts";
import { splitToolHistory } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import {
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "../database/transaction-retry.js";
import { markThreadUnreadForMembers } from "./thread-reads.js";

/**
 * What a group turn reads of its thread: one channel's messages, or only the message that woke
 * it when that message no longer says which channel it came from.
 */
export type GroupTurnHistory = { channelId: string } | { sourceMessageId: string };

const HISTORY_MESSAGE_SELECT_BASE = (botId: string) =>
  ({
    id: true,
    threadId: true,
    seq: true,
    role: true,
    botId: true,
    runId: true,
    blocks: true,
    authorUserId: true,
    createdAt: true,
    replyToMessageId: true,
    replyQuote: true,
    replyTo: { select: { id: true, threadId: true, role: true, botId: true, blocks: true } },
    clientNonce: true,
    steeringMessages: { where: { botId, runId: null }, select: { id: true } },
  }) satisfies Prisma.MessageSelect;

const HISTORY_MESSAGE_SELECT = (botId: string) =>
  ({
    ...HISTORY_MESSAGE_SELECT_BASE(botId),
    // Only the bot's own runs read this: it is what its earlier tool calls were sent and returned.
    toolHistory: true,
  }) satisfies Prisma.MessageSelect;

/**
 * Turns a routine's owner started themselves, in the app or through one of their routines. A
 * reply to anyone else, a connected channel or another bot can carry their words, so a routine
 * run leaves it out.
 */
const OWNER_TURN_TRIGGERS = ["user", "follow_up", "routine"];

/**
 * What a routine run may read of its chat (messages aliased `m`): its owner's own messages and this
 * bot's replies in turns the owner started. A message from a connected channel, or whose blocks
 * cannot all be read as entries with a kind, is left out.
 */
export function routineReadableSql(ownerId: string, botId: string): Prisma.Sql {
  return Prisma.sql`(
    (m.role = 'user' AND m."authorUserId" = ${ownerId}
      AND jsonb_typeof(m.blocks) = 'array'
      AND NOT jsonb_path_exists(m.blocks, '$[*] ? (@.kind == "channel_message" || !(exists(@.kind)))'))
    OR (m.role = 'bot' AND m."botId" = ${botId} AND EXISTS (
      SELECT 1 FROM runs owned WHERE owned.id = m."runId" AND owned."userId" = ${ownerId}
        AND owned.trigger IN (${Prisma.join(OWNER_TURN_TRIGGERS)}))))`;
}

/**
 * Group turns use channel inputs and their own outputs, never private thread history.
 * `steeringMessages` is non-empty for a message still waiting for its own run, which the caller
 * leaves out of this run's history.
 */
export async function loadRunHistoryMessages(
  prisma: PrismaClient,
  run: { id: string; threadId: string; botId: string; userId: string },
  limit: number,
  groupTurn?: GroupTurnHistory,
  /**
   * A routine run acts with its owner's accounts and nobody is there to vouch for anyone else's
   * words, so it reads only what its owner wrote and this bot replied in turns they started, plus
   * the latest replies of the routine's earlier runs, however far back they are.
   */
  routine?: { routineId: string; earlierResults: number },
  options?: {
    /**
     * Skip selecting and decrypting `toolHistory` (and its run-owner lookup) when the caller
     * already knows this run will not replay earlier tool calls. Defaults to `true`.
     */
    includeToolHistory?: boolean;
  },
) {
  const includeToolHistory = options?.includeToolHistory ?? true;
  const readableIds = routine
    ? (
        await prisma.$queryRaw<Array<{ id: string }>>`
          SELECT m.id FROM messages m
          WHERE m."threadId" = ${run.threadId} AND ${routineReadableSql(run.userId, run.botId)}
          ORDER BY m.seq DESC
          LIMIT ${limit}`
      ).map(({ id }) => id)
    : undefined;
  const recentWhere = {
    threadId: run.threadId,
    ...(readableIds ? { id: { in: readableIds } } : {}),
    ...(groupTurn
      ? {
          OR: [
            "channelId" in groupTurn
              ? {
                  role: "user",
                  blocks: {
                    array_contains: [{ kind: "channel_message", channelId: groupTurn.channelId }],
                  },
                }
              : { id: groupTurn.sourceMessageId },
            { role: "bot", runId: run.id },
          ],
        }
      : {}),
  };
  const recent = includeToolHistory
    ? await prisma.message.findMany({
        where: recentWhere,
        orderBy: { seq: "desc" },
        take: limit,
        select: HISTORY_MESSAGE_SELECT(run.botId),
      })
    : (
        await prisma.message.findMany({
          where: recentWhere,
          orderBy: { seq: "desc" },
          take: limit,
          select: HISTORY_MESSAGE_SELECT_BASE(run.botId),
        })
      ).map((message) => ({ ...message, toolHistory: null as string | null }));
  const earlier = routine?.earlierResults
    ? await earlierRoutineResults(prisma, run, {
        routineId: routine.routineId,
        limit: routine.earlierResults,
        includeToolHistory,
      })
    : [];
  const recentIds = new Set(recent.map((message) => message.id));
  const messages = [...recent, ...earlier.filter((message) => !recentIds.has(message.id))]
    .sort((left, right) => right.seq - left.seq)
    // What a message replied to may be anyone's, so a routine reads no reply targets.
    .map((message) =>
      routine ? { ...message, replyToMessageId: null, replyQuote: null, replyTo: null } : message,
    );
  return includeToolHistory ? withOwnToolHistory(prisma, run, messages) : messages;
}

/**
 * How many messages one page of `newestRepliesInChat` holds, the routine's replies and the rest
 * of the chat alike.
 */
const EARLIER_RESULTS_PAGE = 1_000;

/**
 * The last reply of each of the routine's latest completed runs, by its owner, that posted one.
 *
 * The replies are ranked by their place in the chat, which is also the order of their runs unless
 * one run outlived a later one.
 */
async function earlierRoutineResults(
  prisma: PrismaClient,
  run: { id: string; threadId: string; botId: string; userId: string },
  earlier: { routineId: string; limit: number; includeToolHistory: boolean },
) {
  const ids = await newestRepliesInChat(prisma, run, earlier);
  if (!ids.length) return [];
  if (earlier.includeToolHistory) {
    return prisma.message.findMany({
      where: { id: { in: ids } },
      orderBy: { seq: "desc" },
      select: HISTORY_MESSAGE_SELECT(run.botId),
    });
  }
  return (
    await prisma.message.findMany({
      where: { id: { in: ids } },
      orderBy: { seq: "desc" },
      select: HISTORY_MESSAGE_SELECT_BASE(run.botId),
    })
  ).map((message) => ({ ...message, toolHistory: null as string | null }));
}

/**
 * Where the next page of the chat starts and ends: the `seq` of its newest and oldest message,
 * and how many messages it holds. The page holds up to `EARLIER_RESULTS_PAGE` messages, the newest
 * below `below`, or of the whole chat when nothing was read yet. No row comes back when nothing
 * is left below it.
 */
async function chatPageBounds(prisma: PrismaClient, threadId: string, below: number | null) {
  return (
    await prisma.$queryRaw<Array<{ highSeq: number; lowSeq: number; count: number }>>`
    SELECT MAX(seq) AS "highSeq", MIN(seq) AS "lowSeq", COUNT(*)::int AS "count"
    FROM (
      SELECT seq FROM messages
      WHERE "threadId" = ${threadId} ${below === null ? Prisma.empty : Prisma.sql`AND seq < ${below}`}
      ORDER BY seq DESC
      LIMIT ${EARLIER_RESULTS_PAGE}
    ) page
    HAVING COUNT(*) > 0`
  )[0];
}

/**
 * The routine's last replies in the chat, newest first.
 *
 * The chat is read back from its newest message to its oldest, a page of messages at a time.
 * Each page runs from the newest message below the page before down to the thousandth below it,
 * and both ends are read from the chat itself: nothing counts places in the numbering, which an
 * account import fills with gaps and may start at the smallest `seq` there is. A quiet run left
 * nothing in the chat, so the work grows with the chat down to the replies and with nothing else.
 * Each page bounds the `seq` it reads, so Postgres reads it through `messages_threadId_seq_key`
 * and looks up one run per bot message; asked for the routine's runs at once, it reads every
 * quiet run to find the ones that replied. A run counts through its last reply only, so a run
 * that posted again since a page above was read is left out, not reported by an older reply.
 */
async function newestRepliesInChat(
  prisma: PrismaClient,
  run: { id: string; threadId: string; userId: string },
  earlier: { routineId: string; limit: number },
) {
  const ids: string[] = [];
  // The oldest message of the page read last. The first page starts at the chat's newest.
  let below: number | null = null;
  while (ids.length < earlier.limit) {
    const bounds = await chatPageBounds(prisma, run.threadId, below);
    // Nothing of the chat is left below the pages read.
    if (!bounds) break;
    const page = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT m.id FROM messages m
      JOIN LATERAL (
        SELECT r.id, r."routineId", r."threadId", r.status, r."userId" FROM runs r
        WHERE r.id = m."runId"
        LIMIT 1
      ) r ON r."routineId" = ${earlier.routineId} AND r."threadId" = ${run.threadId}
        AND r.id <> ${run.id} AND r.status = 'completed' AND r."userId" = ${run.userId}
      JOIN LATERAL (
        SELECT n.id FROM messages n
        WHERE n."runId" = r.id AND n."threadId" = ${run.threadId} AND n.role = 'bot'
        ORDER BY n.seq DESC
        LIMIT 1
      ) last_reply ON last_reply.id = m.id
      WHERE m."threadId" = ${run.threadId} AND m.role = 'bot'
        AND m.seq >= ${bounds.lowSeq} AND m.seq <= ${bounds.highSeq}
      ORDER BY m.seq DESC
      LIMIT ${earlier.limit - ids.length}`;
    ids.push(...page.map(({ id }) => id));
    // A page short of the whole holds the chat's oldest message.
    if (bounds.count < EARLIER_RESULTS_PAGE) break;
    below = bounds.lowSeq;
  }
  return ids;
}

/**
 * Keeps a reply's tool history only for runs of the same bot started by the same person: in a
 * shared space another member's run of the bot sees the reply as everyone does, never what its
 * tools read (an owner's inbox, say).
 */
async function withOwnToolHistory<
  M extends { runId: string | null; botId: string | null; toolHistory: string | null },
>(prisma: PrismaClient, run: { botId: string; userId: string }, messages: M[]): Promise<M[]> {
  const runIds = [...new Set(messages.flatMap((m) => (m.toolHistory && m.runId ? [m.runId] : [])))];
  if (!runIds.length) return messages;
  const owners = new Map(
    (
      await prisma.run.findMany({
        where: { id: { in: runIds } },
        select: { id: true, userId: true },
      })
    ).map((row) => [row.id, row.userId]),
  );
  return messages.map((m) =>
    m.toolHistory && !(m.botId === run.botId && m.runId && owners.get(m.runId) === run.userId)
      ? { ...m, toolHistory: null }
      : m,
  );
}

/**
 * User image messages belonging to the current run: its source message, steering bound to it
 * (including waiting-input replies), and for helper runs any user messages created under it.
 * Resolves candidate ids through indexed lookups first so Postgres never scans the whole thread.
 */
export async function loadCurrentRunImageMessages(
  prisma: PrismaClient,
  run: {
    id: string;
    threadId: string;
    botId: string;
    trigger: string;
    sourceMessageId: string | null;
  },
) {
  const steering = await prisma.steeringMessage.findMany({
    where: { runId: run.id, botId: run.botId },
    select: { messageId: true },
  });
  const candidateIds = [
    ...new Set([
      ...(run.sourceMessageId ? [run.sourceMessageId] : []),
      ...steering.map((row) => row.messageId),
    ]),
  ];
  const imageFilter = {
    threadId: run.threadId,
    role: "user",
    blocks: { array_contains: [{ kind: "image" }] },
  } as const;
  if (run.trigger !== "helper") {
    if (!candidateIds.length) return [];
    return prisma.message.findMany({
      where: { ...imageFilter, id: { in: candidateIds } },
      select: { id: true, blocks: true },
      orderBy: { seq: "asc" },
    });
  }
  const [byId, byRun] = await Promise.all([
    candidateIds.length
      ? prisma.message.findMany({
          where: { ...imageFilter, id: { in: candidateIds } },
          select: { id: true, seq: true, blocks: true },
          orderBy: { seq: "asc" },
        })
      : [],
    prisma.message.findMany({
      where: { ...imageFilter, runId: run.id },
      select: { id: true, seq: true, blocks: true },
      orderBy: { seq: "asc" },
    }),
  ]);
  const merged = new Map<string, { id: string; seq: number; blocks: Prisma.JsonValue }>();
  for (const row of [...byId, ...byRun]) merged.set(row.id, row);
  return [...merged.values()]
    .sort((left, right) => left.seq - right.seq)
    .map(({ id, blocks }) => ({ id, blocks }));
}

/**
 * User messages whose attachments belong to a run (its source message and claimed steering rows),
 * resolved through indexed lookups so Postgres never scans the whole thread.
 */
export async function loadRunSourceAttachmentMessages(
  client: PrismaClient | Prisma.TransactionClient,
  run: { threadId: string; runId: string; sourceMessageId: string | null },
) {
  const steering = await client.steeringMessage.findMany({
    where: { runId: run.runId, claimedAt: { not: null } },
    select: { messageId: true },
  });
  const candidateIds = [
    ...new Set([
      ...(run.sourceMessageId ? [run.sourceMessageId] : []),
      ...steering.map((row) => row.messageId),
    ]),
  ];
  if (!candidateIds.length) return [];
  return client.message.findMany({
    where: { threadId: run.threadId, role: "user", id: { in: candidateIds } },
    select: { id: true, blocks: true },
    orderBy: { seq: "asc" },
  });
}

/** Marks the bot message that keeps the reply text of a run that failed partway through it. */
export function partialReplyClientNonce(runId: string): string {
  return `partial-reply:${runId}`;
}

export function isPartialReplyClientNonce(clientNonce: string | null | undefined): boolean {
  return Boolean(clientNonce?.startsWith("partial-reply:"));
}

export interface CreateThreadMessageInput {
  threadId: string;
  role: "user" | "bot" | "system";
  blocks: MessageBlock[];
  /** A bot reply's tool calls as sent and returned, for its later runs only. */
  toolHistory?: ToolHistory;
  botId?: string;
  /** The signed-in person who wrote a user message; null when the sender is not a known user. */
  authorUserId?: string;
  replyToMessageId?: string;
  replyQuote?: string;
  runId?: string;
  clientNonce?: string;
  nativeCalendarSessionId?: string;
  nativeCalendarDeviceDigest?: string;
  markUnread?: boolean;
  /** Terminal echo after the run is already cancelled. Every other write stays rejected. */
  allowCancelledRun?: boolean;
  /** The executing attempt's lease; a superseded attempt cannot write. */
  lease?: RunLease;
}

export async function createThreadMessage(prisma: PrismaClient, input: CreateThreadMessageInput) {
  return withTransactionRetry(() =>
    prisma.$transaction(
      (tx: Prisma.TransactionClient) => createThreadMessageInTransaction(tx, input),
      THREAD_LOCK_TRANSACTION_OPTIONS,
    ),
  );
}

export async function createThreadMessageInTransaction(
  tx: Prisma.TransactionClient,
  input: CreateThreadMessageInput,
) {
  const thread = await tx.thread.update({
    where: { id: input.threadId },
    data: { nextMessageSeq: { increment: 1 } },
    select: { nextMessageSeq: true, spaceId: true },
  });
  await assertRunCanWriteHistory(tx, input.runId, {
    allowCancelled: input.allowCancelledRun,
    lease: input.lease,
  });
  // A bot's message is new to everyone in the Space; a person's is new to everyone else.
  if (input.markUnread ?? (input.role === "bot" || input.authorUserId !== undefined)) {
    await markThreadUnreadForMembers(tx, {
      threadId: input.threadId,
      spaceId: thread.spaceId,
      seq: thread.nextMessageSeq - 1,
      exceptUserId: input.authorUserId,
    });
  }
  // Kept calls never stay in the blocks clients read; they go in their own encrypted column.
  const split = splitToolHistory(input.blocks);
  const toolHistory = input.toolHistory ?? split.toolHistory;
  return tx.message.create({
    data: {
      threadId: input.threadId,
      seq: thread.nextMessageSeq - 1,
      role: input.role,
      blocks: split.blocks as Prisma.InputJsonValue,
      ...(toolHistory ? { toolHistory: JSON.stringify(toolHistory) } : {}),
      botId: input.botId,
      authorUserId: input.authorUserId,
      replyToMessageId: input.replyToMessageId,
      replyQuote: input.replyQuote,
      runId: input.runId,
      clientNonce: input.clientNonce,
      nativeCalendarSessionId: input.nativeCalendarSessionId,
      nativeCalendarDeviceDigest: input.nativeCalendarDeviceDigest,
    },
  });
}

/** One lookup for every author on a page. A deleted account has no author. */
export async function loadMessageAuthors(
  db: Pick<Prisma.TransactionClient, "user">,
  userIds: Iterable<string | null | undefined>,
): Promise<Map<string, MessageAuthor>> {
  const ids = [...new Set(userIds)].filter((id): id is string => Boolean(id));
  if (ids.length === 0) return new Map();
  const users = await db.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  });
  return new Map(users.map((user) => [user.id, user]));
}

export async function loadMessageAuthor(
  db: Pick<Prisma.TransactionClient, "user">,
  userId: string | null | undefined,
): Promise<MessageAuthor | undefined> {
  return userId ? (await loadMessageAuthors(db, [userId])).get(userId) : undefined;
}

export class RunHistoryWriteError extends Error {
  constructor() {
    super("Run cannot write thread history");
    this.name = "RunHistoryWriteError";
  }
}

export interface RunLease {
  owner: string;
  fence: number;
}

/**
 * Writes from a run's executing attempt pass its lease. The row stays share-locked until the
 * write commits, so no worker can reclaim the run between this check and the write. Pausing
 * or finishing releases the owner but keeps the fence, so only a newer claim supersedes it.
 */
export async function assertRunCanWriteHistory(
  tx: Prisma.TransactionClient,
  runId?: string,
  options?: { allowCancelled?: boolean; lease?: RunLease },
): Promise<
  | {
      status: string;
      startedAt: Date | null;
      firstResponseAt: Date | null;
      userId: string;
      leaseOwner: string | null;
    }
  | undefined
> {
  if (!runId) return;
  const lease = options?.lease;
  if (lease) await tx.$queryRaw`SELECT id FROM runs WHERE id = ${runId} FOR SHARE`;
  const run = await tx.run.findUnique({
    where: { id: runId },
    select: {
      status: true,
      startedAt: true,
      firstResponseAt: true,
      userId: true,
      leaseOwner: true,
      leaseFence: true,
    },
  });
  if (!run || (run.status === "cancelled" && !options?.allowCancelled)) {
    throw new RunHistoryWriteError();
  }
  if (
    lease &&
    (run.leaseFence !== lease.fence || (run.leaseOwner !== null && run.leaseOwner !== lease.owner))
  ) {
    throw new RunHistoryWriteError();
  }
  return run;
}

/**
 * run.cancelled is recorded by the path that cancelled the run, after the row
 * already reads cancelled — where the liveness assert above would reject it.
 * The event must name its run (clients key off it) and the row must already be
 * cancelled, so it can never announce a cancellation nothing committed.
 */
export async function assertRunIsCancelled(
  tx: Prisma.TransactionClient,
  runId?: string,
): Promise<void> {
  if (!runId) throw new RunHistoryWriteError();
  const run = await tx.run.findUnique({
    where: { id: runId },
    select: { status: true },
  });
  if (run?.status !== "cancelled") {
    throw new RunHistoryWriteError();
  }
}
