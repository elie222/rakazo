import type { SpaceEventDetail } from "@rakazo/contracts";
import {
  SPACE_EVENT_DATA_CEILING_KB,
  SPACE_EVENT_DATA_DEFAULT_KB,
  SpaceEventDeliveriesSchema,
  spaceEventPrefixBase,
} from "@rakazo/contracts";
import { positiveIntFromEnv } from "@rakazo/core";
import { z } from "zod";
import { createRetentionPruner } from "../account/security-events.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { readJsonColumn } from "../database/json-column.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { runAsSystem, runAsSystemInTransaction } from "../database/row-security.js";
import { parseRetentionDays } from "../history/retention-days.js";

const DEFAULT_SPACE_EVENTS_PER_MINUTE = 60;
const EVENTS_PER_MINUTE_CEILING = 100_000;
const PRUNE_BATCH_SIZE = 1_000;
const SENT_TOPICS_KEPT = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

function sentTopics(bot: { id: string; eventTopics: unknown }): string[] {
  return readJsonColumn(
    z.array(z.string()),
    bot.eventTopics,
    { table: "bots", column: "eventTopics", id: bot.id },
    { fallback: [] },
  );
}

export function spaceEventsPerMinute(source: NodeJS.ProcessEnv = process.env): number {
  return positiveIntFromEnv(
    "SPACE_EVENTS_PER_MINUTE",
    source.SPACE_EVENTS_PER_MINUTE,
    DEFAULT_SPACE_EVENTS_PER_MINUTE,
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
  privateChat?: boolean;
};

type StoredSpaceEvent = { id: string; prefix: string; createdAt: Date };

/**
 * Archived bots keep their prefix, so an old name never changes hands. Sent topics are kept on
 * the bot, newest first, so listing them never reads the whole event history.
 */
function noteSender(
  tx: Prisma.TransactionClient,
  event: { spaceId: string; botId: string; topic: string },
) {
  return runAsSystemInTransaction(tx, "note a bot's event prefix and topic", async () => {
    const current = await tx.bot.findUniqueOrThrow({
      where: { id: event.botId },
      select: { name: true, eventPrefix: true, eventTopics: true },
    });
    const sent = sentTopics({ id: event.botId, eventTopics: current.eventTopics });
    let prefix = current.eventPrefix;
    if (!prefix) {
      const base = spaceEventPrefixBase(current.name);
      const taken = new Set(
        (
          await tx.bot.findMany({
            where: { spaceId: event.spaceId, eventPrefix: { startsWith: base } },
            select: { eventPrefix: true },
          })
        ).map((row) => row.eventPrefix),
      );
      prefix = base;
      for (let n = 2; taken.has(prefix); n += 1) prefix = `${base}_${n}`;
    } else if (sent[0] === event.topic) {
      return prefix;
    }
    const topics = [event.topic, ...sent.filter((topic) => topic !== event.topic)].slice(
      0,
      SENT_TOPICS_KEPT,
    );
    // Raw, so naming its events doesn't count as a settings change that reorders the bot list.
    await tx.$executeRaw`UPDATE bots SET "eventPrefix" = ${prefix}, "eventTopics" = ${JSON.stringify(topics)}::jsonb WHERE id = ${event.botId}`;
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
      // Every member's bots share the Space's allowance, so the count reads past row security.
      const recent = await runAsSystemInTransaction(tx, "count a Space's events this minute", () =>
        tx.spaceEvent.count({
          where: { spaceId: input.spaceId, createdAt: { gt: new Date(now.getTime() - 60_000) } },
        }),
      );
      if (recent >= options.perMinute)
        return { ok: false as const, reason: "rate_limited" as const };
      const prefix = await noteSender(tx, input);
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
          privateChat: input.privateChat ?? false,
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
          SELECT id FROM space_events WHERE "createdAt" < ${cutoff} AND "deliveredAt" IS NOT NULL
          ORDER BY "createdAt", id LIMIT ${PRUNE_BATCH_SIZE} FOR UPDATE SKIP LOCKED
        )
      `;
      total += removed;
      if (removed < PRUNE_BATCH_SIZE) return total;
    }
  });
}

/**
 * A departing member's private chats stay theirs, so the bots they hand over keep only the topics
 * a shared chat sent.
 */
export function keepSharedSentTopics(
  tx: Prisma.TransactionClient,
  member: { spaceId: string; userId: string },
) {
  return runAsSystemInTransaction(
    tx,
    "keep a departing member's shared event topics",
    () =>
      tx.$executeRaw`
      UPDATE bots b SET "eventTopics" = COALESCE((
        SELECT jsonb_agg(sent.topic ORDER BY sent.position)
        FROM jsonb_array_elements_text(b."eventTopics") WITH ORDINALITY AS sent(topic, position)
        WHERE EXISTS (
          SELECT 1 FROM space_events e
          WHERE e."botId" = b.id AND e.topic = sent.topic AND NOT e."privateChat"
        )
      ), '[]'::jsonb)
      WHERE b."spaceId" = ${member.spaceId} AND b."userId" = ${member.userId}
        AND jsonb_array_length(b."eventTopics") > 0
    `,
  );
}

export function createSpaceEventPruner(prisma: PrismaClient, retentionDays: number) {
  return createRetentionPruner("space_events", (at) => pruneSpaceEvents(prisma, retentionDays, at));
}

export async function spaceEventSources(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
) {
  const bots = await prisma.bot.findMany({
    where: { spaceId: owner.spaceId, userId: owner.userId, archivedAt: null },
    select: { id: true, name: true, eventPrefix: true, eventTopics: true },
    orderBy: { name: "asc" },
  });
  return bots.map((bot) => ({
    botId: bot.id,
    name: bot.name,
    prefix: bot.eventPrefix,
    topics: sentTopics(bot),
  }));
}

/** One of the owner's events with who it woke and who it passed; null when it is not theirs. */
export async function spaceEventDetail(
  prisma: PrismaClient,
  owner: { spaceId: string; userId: string },
  eventId: string,
): Promise<SpaceEventDetail | null> {
  const event = await prisma.spaceEvent.findFirst({
    where: { id: eventId, spaceId: owner.spaceId, userId: owner.userId },
    select: {
      id: true,
      botId: true,
      prefix: true,
      topic: true,
      payload: true,
      hop: true,
      deliveries: true,
      deliveredAt: true,
      createdAt: true,
      bot: { select: { name: true } },
    },
  });
  if (!event) return null;
  const deliveries = readJsonColumn(
    SpaceEventDeliveriesSchema,
    event.deliveries,
    { table: "space_events", column: "deliveries", id: event.id },
    { fallback: { fired: [], asleep: [] } },
  );
  const listeners = [
    ...deliveries.fired.map((listener) => ({ ...listener, fired: true })),
    ...deliveries.asleep.map((listener) => ({ ...listener, fired: false })),
  ];
  const [bots, routines] = await Promise.all([
    prisma.bot.findMany({
      where: { id: { in: listeners.map((l) => l.botId) }, spaceId: owner.spaceId },
      select: { id: true, name: true },
    }),
    prisma.routine.findMany({
      where: { id: { in: listeners.map((l) => l.routineId) }, spaceId: owner.spaceId },
      select: { id: true, name: true },
    }),
  ]);
  const botName = new Map(bots.map((bot) => [bot.id, bot.name]));
  const routineName = new Map(routines.map((routine) => [routine.id, routine.name]));
  const receivers = new Map<string, SpaceEventDetail["receivers"][number]>();
  for (const listener of listeners) {
    const name = botName.get(listener.botId);
    if (name === undefined) continue;
    const key = `${listener.botId}:${listener.fired}`;
    const receiver = receivers.get(key) ?? {
      botId: listener.botId,
      name,
      fired: listener.fired,
      routines: [],
    };
    receiver.routines.push({
      id: listener.routineId,
      name: routineName.get(listener.routineId) ?? "",
      where: listener.where,
    });
    receivers.set(key, receiver);
  }
  return {
    id: event.id,
    event: `${event.prefix}.${event.topic}`,
    topic: event.topic,
    sender: { botId: event.botId, name: event.bot.name },
    data: readJsonColumn(
      z.record(z.string(), z.unknown()),
      event.payload,
      { table: "space_events", column: "payload", id: event.id },
      { fallback: {} },
    ),
    hop: event.hop,
    createdAt: event.createdAt.toISOString(),
    deliveredAt: event.deliveredAt?.toISOString() ?? null,
    receivers: [...receivers.values()],
  };
}
