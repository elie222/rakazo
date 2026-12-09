import {
  SPACE_EVENT_DATA_CEILING_KB,
  SPACE_EVENT_DATA_DEFAULT_KB,
  spaceEventPrefixBase,
} from "@rakazo/contracts";
import { positiveIntFromEnv } from "@rakazo/core";
import { createRetentionPruner } from "../account/security-events.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { runAsSystem, runAsSystemInTransaction } from "../database/row-security.js";
import { parseRetentionDays } from "../history/retention-days.js";

const DEFAULT_EVENTS_PER_MINUTE_PER_SPACE = 60;
const EVENTS_PER_MINUTE_CEILING = 100_000;
const PRUNE_BATCH_SIZE = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function spaceEventsPerMinute(source: NodeJS.ProcessEnv = process.env): number {
  return positiveIntFromEnv(
    "EVENTS_PER_MINUTE_PER_SPACE",
    source.EVENTS_PER_MINUTE_PER_SPACE,
    DEFAULT_EVENTS_PER_MINUTE_PER_SPACE,
    EVENTS_PER_MINUTE_CEILING,
  );
}

export function spaceEventDataMaxBytes(source: NodeJS.ProcessEnv = process.env): number {
  return (
    positiveIntFromEnv(
      "SPACE_EVENT_DATA_MAX_KB",
      source.SPACE_EVENT_DATA_MAX_KB,
      SPACE_EVENT_DATA_DEFAULT_KB,
      SPACE_EVENT_DATA_CEILING_KB,
    ) * 1024
  );
}

export function spaceEventRetentionDays(source: NodeJS.ProcessEnv = process.env): number | null {
  return parseRetentionDays("SPACE_EVENT_RETENTION_DAYS", source.SPACE_EVENT_RETENTION_DAYS, null);
}

type SpaceEventInput = {
  spaceId: string;
  botId: string;
  userId: string;
  topic: string;
  payload: Prisma.InputJsonObject;
  hop: number;
  runId?: string | null;
  routineId?: string | null;
  effectKey?: string;
};

type StoredSpaceEvent = { id: string; prefix: string; createdAt: Date };

/** Archived agents keep theirs, so an old name never changes hands. */
function eventPrefixFor(tx: Prisma.TransactionClient, bot: { spaceId: string; botId: string }) {
  return runAsSystemInTransaction(tx, "set an agent's event prefix", async () => {
    const current = await tx.bot.findUniqueOrThrow({
      where: { id: bot.botId },
      select: { name: true, eventPrefix: true },
    });
    if (current.eventPrefix) return current.eventPrefix;
    const base = spaceEventPrefixBase(current.name);
    const taken = new Set(
      (
        await tx.bot.findMany({
          where: { spaceId: bot.spaceId, eventPrefix: { startsWith: base } },
          select: { eventPrefix: true },
        })
      ).map((row) => row.eventPrefix),
    );
    let prefix = base;
    for (let n = 2; taken.has(prefix); n += 1) prefix = `${base}_${n}`;
    // Raw, so naming its events doesn't count as a settings change that reorders the bot list.
    await tx.$executeRaw`UPDATE bots SET "eventPrefix" = ${prefix} WHERE id = ${bot.botId}`;
    return prefix;
  });
}

export async function recordSpaceEvent(
  prisma: PrismaClient,
  input: SpaceEventInput,
  options: {
    perMinute: number;
    now?: Date;
    alsoInTransaction?: (tx: Prisma.TransactionClient, event: StoredSpaceEvent) => Promise<void>;
  },
): Promise<
  { ok: true; event: StoredSpaceEvent; replayed: boolean } | { ok: false; reason: "rate_limited" }
> {
  const replay = () =>
    input.effectKey
      ? prisma.spaceEvent.findUnique({
          where: { botId_effectKey: { botId: input.botId, effectKey: input.effectKey } },
          select: { id: true, prefix: true, createdAt: true },
        })
      : null;
  const earlier = await replay();
  if (earlier) return { ok: true, event: earlier, replayed: true };
  const now = options.now ?? new Date();
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('space_events'), hashtext(${input.spaceId}))`;
      // Every member's agents share the Space's allowance, so the count reads past row security.
      const recent = await runAsSystemInTransaction(tx, "count a Space's events this minute", () =>
        tx.spaceEvent.count({
          where: { spaceId: input.spaceId, createdAt: { gt: new Date(now.getTime() - 60_000) } },
        }),
      );
      if (recent >= options.perMinute)
        return { ok: false as const, reason: "rate_limited" as const };
      const prefix = await eventPrefixFor(tx, input);
      const event = await tx.spaceEvent.create({
        data: {
          spaceId: input.spaceId,
          botId: input.botId,
          userId: input.userId,
          prefix,
          topic: input.topic,
          payload: input.payload,
          hop: input.hop,
          runId: input.runId ?? null,
          routineId: input.routineId ?? null,
          effectKey: input.effectKey ?? null,
          createdAt: now,
        },
        select: { id: true, prefix: true, createdAt: true },
      });
      await options.alsoInTransaction?.(tx, event);
      return { ok: true as const, event, replayed: false };
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const stored = await replay();
    if (!stored) throw error;
    return { ok: true, event: stored, replayed: true };
  }
}

function pruneSpaceEvents(prisma: PrismaClient, retentionDays: number, now: Date) {
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  return runAsSystem("prune space events", async () => {
    let total = 0;
    for (;;) {
      const removed = await prisma.$executeRaw`
        DELETE FROM space_events
        WHERE id IN (
          SELECT id FROM space_events WHERE "createdAt" < ${cutoff}
          ORDER BY "createdAt", id LIMIT ${PRUNE_BATCH_SIZE} FOR UPDATE SKIP LOCKED
        )
      `;
      total += removed;
      if (removed < PRUNE_BATCH_SIZE) return total;
    }
  });
}

export function createSpaceEventPruner(prisma: PrismaClient, retentionDays: number) {
  return createRetentionPruner("space_events", (at) => pruneSpaceEvents(prisma, retentionDays, at));
}

export async function spaceEventSources(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
) {
  const [bots, topics] = await Promise.all([
    prisma.bot.findMany({
      where: { spaceId: owner.spaceId, userId: owner.userId, archivedAt: null },
      select: { id: true, name: true, eventPrefix: true },
      orderBy: { name: "asc" },
    }),
    prisma.spaceEvent.groupBy({
      by: ["botId", "topic"],
      where: { spaceId: owner.spaceId, userId: owner.userId },
      _max: { createdAt: true },
    }),
  ]);
  const latest = (row: (typeof topics)[number]) => row._max.createdAt?.getTime() ?? 0;
  return bots.map((bot) => ({
    botId: bot.id,
    name: bot.name,
    prefix: bot.eventPrefix,
    topics: topics
      .filter((row) => row.botId === bot.id)
      .sort((a, b) => latest(b) - latest(a))
      .map((row) => row.topic),
  }));
}
