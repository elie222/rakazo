import { randomUUID } from "node:crypto";
import type { MessageAuthor, MessageBlock, ReplyQuote, ToolHistory } from "@rakazo/contracts";
import { CHAT_MOVED_ERROR_CODE, ReplyQuotesSchema } from "@rakazo/contracts";
import { ClientError, splitToolHistory } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { lockRows } from "../database/row-locks.js";
import { THREAD_LOCK_TRANSACTION_OPTIONS, transaction } from "../database/transaction-retry.js";
import type { CachedHistoryMessage } from "./history-message-cache.js";
import { historyMessageCacheFor } from "./history-message-cache.js";
import { advanceSenderRead, updateMessageReads } from "./thread-reads.js";

/** Find a newer message that supersedes a failed reply. Saved peer updates carry no work. */
export function findNewerReplyInput(
  tx: Pick<Prisma.TransactionClient, "message">,
  { threadId, afterSeq }: { threadId: string; afterSeq: number },
) {
  return tx.message.findFirst({
    where: {
      threadId,
      role: "user",
      seq: { gt: afterSeq },
      NOT: {
        runId: null,
        authorUserId: null,
        blocks: { array_contains: [{ kind: "bot_message_received" }] },
      },
    },
    select: { id: true },
  });
}

/** The passages a stored reply quotes, for showing it; none when the column is empty or unreadable. */
export function storedReplyQuotes(message: { id: string; replyQuotes?: unknown }): ReplyQuote[] {
  if (message.replyQuotes == null) return [];
  return readJsonColumn(
    ReplyQuotesSchema,
    message.replyQuotes,
    { table: "messages", column: "replyQuotes", id: message.id },
    { fallback: [] },
  );
}

/**
 * What a group turn reads of its thread: one channel's messages, or only the message that woke
 * it when that message no longer says which channel it came from.
 */
export type GroupTurnHistory = { channelId: string } | { sourceMessageId: string };

const HISTORY_MESSAGE_REPLY_TO_SELECT = {
  id: true,
  threadId: true,
  role: true,
  botId: true,
  blocks: true,
} satisfies Prisma.MessageSelect;

const HISTORY_MESSAGE_SCALAR_SELECT_BASE = {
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
  replyQuotes: true,
  clientNonce: true,
} satisfies Prisma.MessageSelect;

const HISTORY_MESSAGE_SCALAR_SELECT = {
  ...HISTORY_MESSAGE_SCALAR_SELECT_BASE,
  // Only the bot's own runs read this: it is what its earlier tool calls were sent and returned.
  toolHistory: true,
} satisfies Prisma.MessageSelect;

const HISTORY_MESSAGE_SELECT_BASE = (botId: string) =>
  ({
    ...HISTORY_MESSAGE_SCALAR_SELECT_BASE,
    replyTo: { select: HISTORY_MESSAGE_REPLY_TO_SELECT },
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

function afterCompactionCursorSql(threadId: string): Prisma.Sql {
  return Prisma.sql`m.seq > COALESCE((
    SELECT t."historyCompactedUpToSeq" FROM threads t WHERE t.id = ${threadId}
  ), -1)`;
}

type RoutineHistorySource = { routineId: string } | { personalPrefix: string };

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
   * the latest replies of the routine's earlier runs. Both reads start after the thread's
   * compaction cursor.
   */
  routine?: RoutineHistorySource & { earlierResults: number; ownerMessages?: number },
  options?: {
    /**
     * Skip selecting and decrypting `toolHistory` (and its run-owner lookup) when the caller
     * already knows this run will not replay earlier tool calls. Defaults to `true`.
     */
    afterSeq?: number;
    throughSeq?: number;
    includeToolHistory?: boolean;
  },
) {
  const includeToolHistory = options?.includeToolHistory ?? true;
  const routineWindow = Prisma.sql`m."threadId" = ${run.threadId}
    AND ${afterCompactionCursorSql(run.threadId)} AND ${routineReadableSql(run.userId, run.botId)}`;
  const readableIds = routine
    ? (
        await prisma.$queryRaw<Array<{ id: string }>>`
          (SELECT m.id FROM messages m
           WHERE ${routineWindow}
           ORDER BY m.seq DESC LIMIT ${limit})
          ${
            routine.ownerMessages && limit > 0
              ? Prisma.sql`UNION
            (SELECT m.id FROM messages m
             WHERE ${routineWindow} AND m.role = 'user'
             ORDER BY m.seq DESC LIMIT ${routine.ownerMessages})`
              : Prisma.empty
          }`
      ).map(({ id }) => id)
    : undefined;
  const recentLimit = limit > 0 ? limit + (routine?.ownerMessages ?? 0) : 0;
  const seqRange =
    options?.afterSeq !== undefined || options?.throughSeq !== undefined
      ? {
          seq: {
            ...(options.afterSeq === undefined ? {} : { gt: options.afterSeq }),
            ...(options.throughSeq === undefined ? {} : { lte: options.throughSeq }),
          },
        }
      : {};
  const recentWhere = {
    ...seqRange,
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
  const cache =
    !routine && !groupTurn && recentLimit > 0 ? historyMessageCacheFor(prisma) : undefined;
  const usesCachedHistory = Boolean(cache && typeof prisma.$queryRaw === "function");
  const preloadedRunOwners = usesCachedHistory ? new Map<string, string | null>() : undefined;
  const recent =
    usesCachedHistory && cache
      ? await loadCachedThreadHistory(
          prisma,
          cache,
          run,
          recentLimit,
          includeToolHistory,
          options,
          preloadedRunOwners,
        )
      : includeToolHistory
        ? (
            await prisma.message.findMany({
              where: recentWhere,
              orderBy: { seq: "desc" },
              take: recentLimit,
              select: HISTORY_MESSAGE_SELECT(run.botId),
            })
          ).map((message) => ({ ...message, runStatus: null as string | null }))
        : (
            await prisma.message.findMany({
              where: recentWhere,
              orderBy: { seq: "desc" },
              take: recentLimit,
              select: HISTORY_MESSAGE_SELECT_BASE(run.botId),
            })
          ).map((message) => ({
            ...message,
            toolHistory: null as string | null,
            runStatus: null as string | null,
          }));
  const earlier = routine?.earlierResults
    ? await earlierRoutineResults(prisma, run, {
        source: routine,
        limit: routine.earlierResults,
        includeToolHistory,
      })
    : [];
  const recentIds = new Set(recent.map((message) => message.id));
  const messages = [...recent, ...earlier.filter((message) => !recentIds.has(message.id))]
    .sort((left, right) => right.seq - left.seq)
    // What a message replied to may be anyone's, so a routine reads no reply targets.
    .map((message) => ({
      ...message,
      ...(routine
        ? { replyToMessageId: null, replyQuote: null, replyQuotes: null, replyTo: null }
        : {}),
      // A result already in the recent window uses that window's replay budget.
      earlierRoutineResult: !recentIds.has(message.id),
    }));
  return withRunHistoryMetadata(prisma, run, messages, {
    includeToolHistory,
    preloadedRunOwners,
    hasPreloadedRunStatus: usesCachedHistory,
  });
}

/**
 * The last reply of each of the routine's latest completed runs, by its owner, that posted one.
 * Each run costs one index lookup, so a long history of quiet runs stays cheap.
 */
async function earlierRoutineResults(
  prisma: PrismaClient,
  run: { id: string; threadId: string; botId: string; userId: string },
  earlier: { source: RoutineHistorySource; limit: number; includeToolHistory: boolean },
) {
  const source =
    "routineId" in earlier.source
      ? Prisma.sql`r."routineId" = ${earlier.source.routineId}`
      : Prisma.sql`r.trigger = 'routine' AND r."botId" = ${run.botId}
        AND starts_with(r."clientNonce", ${earlier.source.personalPrefix})`;
  const latest = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT last_reply.id FROM runs r
    CROSS JOIN LATERAL (
      SELECT m.id FROM messages m
      WHERE m."runId" = r.id AND m."threadId" = ${run.threadId} AND m.role = 'bot'
        AND ${afterCompactionCursorSql(run.threadId)}
      ORDER BY m.seq DESC
      LIMIT 1
    ) last_reply
    WHERE ${source} AND r."threadId" = ${run.threadId}
      AND r.id <> ${run.id} AND r.status = 'completed' AND r."userId" = ${run.userId}
    ORDER BY r."createdAt" DESC
    LIMIT ${earlier.limit}`;
  if (!latest.length) return [];
  const ids = latest.map(({ id }) => id);
  if (earlier.includeToolHistory) {
    return (
      await prisma.message.findMany({
        where: { id: { in: ids } },
        orderBy: { seq: "desc" },
        select: HISTORY_MESSAGE_SELECT(run.botId),
      })
    ).map((message) => ({ ...message, runStatus: null as string | null }));
  }
  return (
    await prisma.message.findMany({
      where: { id: { in: ids } },
      orderBy: { seq: "desc" },
      select: HISTORY_MESSAGE_SELECT_BASE(run.botId),
    })
  ).map((message) => ({
    ...message,
    toolHistory: null as string | null,
    runStatus: null as string | null,
  }));
}

async function loadCachedThreadHistory(
  prisma: PrismaClient,
  cache: NonNullable<ReturnType<typeof historyMessageCacheFor>>,
  run: { id: string; threadId: string; botId: string; userId: string },
  limit: number,
  includeToolHistory: boolean,
  options?: { afterSeq?: number; throughSeq?: number },
  preloadedRunOwners?: Map<string, string | null>,
): Promise<CachedHistoryMessage[]> {
  const afterFilter =
    options?.afterSeq === undefined ? Prisma.empty : Prisma.sql`AND m.seq > ${options.afterSeq}`;
  const throughFilter =
    options?.throughSeq === undefined
      ? Prisma.empty
      : Prisma.sql`AND m.seq <= ${options.throughSeq}`;
  const refs = await prisma.$queryRaw<
    Array<{
      id: string;
      ver: string;
      replyVer: string | null;
      replyToMessageId: string | null;
      runId: string | null;
      runUserId: string | null;
      runStatus: string | null;
      steeringId: string | null;
    }>
  >`
    SELECT m.id, m.xmin::text AS ver, r.xmin::text AS "replyVer",
      m."replyToMessageId" AS "replyToMessageId",
      m."runId" AS "runId",
      rn."userId" AS "runUserId",
      rn.status AS "runStatus",
      (
        SELECT s.id FROM steering_messages s
        WHERE s."messageId" = m.id AND s."botId" = ${run.botId} AND s."runId" IS NULL
        LIMIT 1
      ) AS "steeringId"
    FROM messages m
    LEFT JOIN messages r ON r.id = m."replyToMessageId"
    LEFT JOIN runs rn ON rn.id = m."runId"
    WHERE m."threadId" = ${run.threadId}
      ${afterFilter}
      ${throughFilter}
    ORDER BY m.seq DESC
    LIMIT ${limit}`;
  if (!refs.length) return [];

  const resolved = new Map<string, CachedHistoryMessage>();
  const missedRefs: (typeof refs)[number][] = [];
  const refById = new Map<string, (typeof refs)[number]>();
  for (const ref of refs) {
    refById.set(ref.id, ref);
    if (ref.runId) {
      if (ref.runUserId) cache.setRunOwner(ref.runId, ref.runUserId);
      preloadedRunOwners?.set(ref.runId, ref.runUserId);
    }
    if (!ref.steeringId) {
      const hit = cache.getMessage(run.threadId, ref.id, ref.ver, ref.replyVer, includeToolHistory);
      if (hit) {
        resolved.set(ref.id, { ...hit, runStatus: ref.runStatus ?? null });
        continue;
      }
    }
    missedRefs.push(ref);
  }

  if (missedRefs.length > 0) {
    const missedIds = missedRefs.map((ref) => ref.id);
    const missedReplyIds = [
      ...new Set(missedRefs.flatMap((ref) => (ref.replyToMessageId ? [ref.replyToMessageId] : []))),
    ];
    const [fetched, replyRows] = await Promise.all([
      includeToolHistory
        ? prisma.message.findMany({
            where: { threadId: run.threadId, id: { in: missedIds } },
            select: HISTORY_MESSAGE_SCALAR_SELECT,
          })
        : prisma.message
            .findMany({
              where: { threadId: run.threadId, id: { in: missedIds } },
              select: HISTORY_MESSAGE_SCALAR_SELECT_BASE,
            })
            .then((rows) =>
              rows.map((message) => ({ ...message, toolHistory: null as string | null })),
            ),
      missedReplyIds.length > 0
        ? prisma.message.findMany({
            where: { id: { in: missedReplyIds } },
            select: HISTORY_MESSAGE_REPLY_TO_SELECT,
          })
        : Promise.resolve([]),
    ]);
    const replyById = new Map(replyRows.map((reply) => [reply.id, reply]));
    for (const scalar of fetched) {
      const ref = refById.get(scalar.id);
      const row: CachedHistoryMessage = {
        ...scalar,
        replyTo: scalar.replyToMessageId ? (replyById.get(scalar.replyToMessageId) ?? null) : null,
        steeringMessages: ref?.steeringId ? [{ id: ref.steeringId }] : [],
        runStatus: ref?.runStatus ?? null,
      };
      resolved.set(row.id, row);
      if (ref && !ref.steeringId) {
        cache.setMessage(run.threadId, ref.ver, ref.replyVer, includeToolHistory, row);
      }
    }
  }

  const ordered: CachedHistoryMessage[] = [];
  for (const ref of refs) {
    const row = resolved.get(ref.id);
    if (row) ordered.push(row);
  }
  return ordered;
}

/**
 * Keeps a reply's tool history only for runs of the same bot started by the same person: in a
 * shared space another member's run of the bot sees the reply as everyone does, never what its
 * tools read (an owner's inbox, say). Also hydrates live run status for user messages when the
 * uncached loader path did not already join `runs`.
 */
async function withRunHistoryMetadata<
  M extends {
    role: string;
    runId: string | null;
    botId: string | null;
    toolHistory: string | null;
    runStatus: string | null;
  },
>(
  prisma: PrismaClient,
  run: { botId: string; userId: string },
  messages: M[],
  options: {
    includeToolHistory: boolean;
    preloadedRunOwners?: ReadonlyMap<string, string | null>;
    hasPreloadedRunStatus: boolean;
  },
): Promise<M[]> {
  const { includeToolHistory, preloadedRunOwners, hasPreloadedRunStatus } = options;
  const ownerRunIds = includeToolHistory
    ? [...new Set(messages.flatMap((m) => (m.toolHistory && m.runId ? [m.runId] : [])))]
    : [];
  const statusRunIds = hasPreloadedRunStatus
    ? []
    : [...new Set(messages.flatMap((m) => (m.role === "user" && m.runId ? [m.runId] : [])))];
  if (!ownerRunIds.length && !statusRunIds.length) return messages;
  const cache = historyMessageCacheFor(prisma);
  const owners = new Map<string, string>();
  const statuses = new Map<string, string>();
  const missedOwnerRunIds: string[] = [];
  for (const runId of ownerRunIds) {
    if (preloadedRunOwners?.has(runId)) {
      const preloaded = preloadedRunOwners.get(runId);
      if (preloaded != null) owners.set(runId, preloaded);
      continue;
    }
    const cachedOwner = cache?.getRunOwner(runId);
    if (cachedOwner !== undefined) owners.set(runId, cachedOwner);
    else missedOwnerRunIds.push(runId);
  }
  const missedRunIds = [...new Set([...missedOwnerRunIds, ...statusRunIds])];
  if (missedRunIds.length > 0 && typeof prisma.run?.findMany === "function") {
    for (const row of await prisma.run.findMany({
      where: { id: { in: missedRunIds } },
      select: { id: true, userId: true, status: true },
    })) {
      if (row.userId !== undefined) {
        owners.set(row.id, row.userId);
        cache?.setRunOwner(row.id, row.userId);
      }
      if (row.status !== undefined) {
        statuses.set(row.id, row.status);
      }
    }
  }
  return messages.map((m) => {
    const clearToolHistory =
      includeToolHistory &&
      Boolean(m.toolHistory) &&
      !(m.botId === run.botId && m.runId && owners.get(m.runId) === run.userId);
    const runStatus = hasPreloadedRunStatus
      ? m.runStatus
      : m.role === "user" && m.runId
        ? (statuses.get(m.runId) ?? null)
        : null;
    if (!clearToolHistory && runStatus === m.runStatus) return m;
    return {
      ...m,
      ...(clearToolHistory ? { toolHistory: null } : {}),
      runStatus,
    };
  });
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
  replyQuotes?: ReplyQuote[];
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
  return transaction(
    prisma,
    (tx) => createThreadMessageInTransaction(tx, input),
    THREAD_LOCK_TRANSACTION_OPTIONS,
  );
}

export async function createThreadMessageInTransaction(
  tx: Prisma.TransactionClient,
  input: CreateThreadMessageInput,
  // For a new user turn only. The same transaction inserts the run referencing this message.
  options?: { reserveSourceRun: boolean },
) {
  const sender =
    options?.reserveSourceRun && input.role === "user" && input.authorUserId
      ? await advanceSenderRead(tx, input.threadId, input.authorUserId)
      : undefined;
  const thread =
    sender ??
    (await tx.thread.update({
      where: { id: input.threadId },
      data: { nextMessageSeq: { increment: 1 } },
      select: { nextMessageSeq: true, spaceId: true },
    }));
  await assertRunCanWriteHistory(tx, input.runId, {
    allowCancelled: input.allowCancelledRun,
    lease: input.lease,
  });
  // A bot's message is new to everyone in the Space; a person's is new to everyone else.
  await updateMessageReads(tx, {
    threadId: input.threadId,
    spaceId: thread.spaceId,
    seq: thread.nextMessageSeq - 1,
    authorUserId: input.authorUserId,
    markUnread:
      (sender?.others ?? true) &&
      (input.markUnread ?? (input.role === "bot" || input.authorUserId !== undefined)),
    markAuthorRead: !sender && input.role === "user" && input.authorUserId !== undefined,
  });
  // Kept calls never stay in the blocks clients read; they go in their own encrypted column.
  const split = splitToolHistory(input.blocks);
  const toolHistory = input.toolHistory ?? split.toolHistory;
  return tx.message
    .create({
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
        ...(input.replyQuotes ? { replyQuotes: input.replyQuotes } : {}),
        runId:
          input.runId ??
          (input.role === "user" && options?.reserveSourceRun ? randomUUID() : undefined),
        clientNonce: input.clientNonce,
        nativeCalendarSessionId: input.nativeCalendarSessionId,
        nativeCalendarDeviceDigest: input.nativeCalendarDeviceDigest,
      },
    })
    .catch((error: unknown) => {
      // Row security takes no person's message into a bot's shared chat once the bot gives each
      // member a private chat: the bot switched after this send found its chat.
      if (input.role === "user" && databaseErrorCode(error) === "42501") throw new ChatMovedError();
      throw error;
    });
}

/**
 * A send or upload aimed at a chat the client no longer should show: the bot switched between
 * one shared chat and private chats after the chat was loaded.
 */
export class ChatMovedError extends ClientError {
  constructor() {
    super("CONFLICT", "This chat changed. Open it again to send.", CHAT_MOVED_ERROR_CODE);
  }
}

function databaseErrorCode(error: unknown): unknown {
  const fields = error as {
    cause?: { originalCode?: unknown };
    meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } };
  } | null;
  return fields?.meta?.driverAdapterError?.cause?.originalCode ?? fields?.cause?.originalCode;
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
) {
  if (!runId) return;
  const lease = options?.lease;
  if (lease) await lockRows(tx, { runs: runId }, { mode: "share" });
  const run = await tx.run.findUnique({
    where: { id: runId },
    select: {
      status: true,
      startedAt: true,
      firstResponseAt: true,
      userId: true,
      leaseOwner: true,
      leaseFence: true,
      trigger: true,
      routineId: true,
      createdAt: true,
      completedAt: true,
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
export async function assertRunIsCancelled(tx: Prisma.TransactionClient, runId?: string) {
  const run = await assertRunCanWriteHistory(tx, runId, { allowCancelled: true });
  if (run?.status !== "cancelled") {
    throw new RunHistoryWriteError();
  }
  return run;
}
