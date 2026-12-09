import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import type { RoutineSpaceEvent } from "@rakazo/contracts";
import {
  RoutineSpaceEventsSchema,
  SPACE_EVENT_MAX_HOPS,
  SpaceEventTopicSchema,
} from "@rakazo/contracts";
import {
  eventPassesFilter,
  INBOUND_ROUTINE_MAX,
  jsonRoutineEvent,
  nextBotMessageHop,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  accountDeactivated,
  isPrivateBot,
  recordSpaceEvent,
  SpaceDeletionInProgressError,
  spaceEventDataMaxBytes,
  spaceEventsPerMinute,
  spacePaused,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { currentBotMessageHop } from "../messaging/bot-messages.js";
import { ownerChatThreadId } from "../threads/linked-chat-thread.js";
import type { InboundEvents } from "../webhooks/inbound-delivery.js";
import { deliverInboundEvent, inboundRoutineOwnerWhere } from "../webhooks/inbound-delivery.js";
import { formatSpaceEventPrompt } from "./space-event.prompt.js";

type SpaceEventDeps = {
  prisma: PrismaClient;
  events: InboundEvents;
  jobs: Pick<JobPublisher, "enqueue" | "enqueueIn" | "cancel">;
};

/** Longer than a delivery takes, so the backup only runs when the sender's process stopped. */
const DELIVERY_BACKUP_DELAY_MS = 5 * 60_000;

function spaceEventDeliverJobKey(eventId: string): string {
  return `space_event.deliver:${eventId}`;
}

function spaceEventDeliverJob(eventId: string, availableAt: Date): BackgroundJob {
  return {
    name: "space_event.deliver",
    payload: { eventId },
    availableAt,
    replaceKey: spaceEventDeliverJobKey(eventId),
  };
}

/** The data an agent sends, as JSON it may store, or why it can't. */
function eventData(raw: unknown): { data: Prisma.InputJsonObject } | { error: string } {
  if (raw === undefined || raw === null) return { data: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "data must be an object of named fields. Nothing was sent." };
  }
  const json = JSON.stringify(raw);
  const maxBytes = spaceEventDataMaxBytes();
  if (Buffer.byteLength(json, "utf8") > maxBytes) {
    return {
      error: `data is over ${maxBytes / 1024} KB. Send a path or a link to big content instead. Nothing was sent.`,
    };
  }
  return { data: JSON.parse(json) as Prisma.InputJsonObject };
}

/**
 * Sends one event as the run's bot: stored with who sent it and what run and routine caused it,
 * then delivered to the routines listening, with a backup job in case this process stops first.
 */
export async function emitSpaceEvent(
  deps: SpaceEventDeps,
  run: {
    id: string;
    spaceId: string;
    userId: string;
    botId: string;
    routineId?: string | null;
    sourceMessageId?: string | null;
  },
  input: { topic: unknown; data: unknown; effectKey?: string },
): Promise<{ ok: true; event: string; replayed?: true; note?: string } | { error: string }> {
  const topic = SpaceEventTopicSchema.safeParse(String(input.topic ?? ""));
  if (!topic.success) {
    return { error: `${topic.error.issues[0]?.message ?? "Invalid topic"}. Nothing was sent.` };
  }
  const data = eventData(input.data);
  if ("error" in data) return data;
  const hop = nextBotMessageHop(await currentBotMessageHop(deps.prisma, run.sourceMessageId));
  if (hop > SPACE_EVENT_MAX_HOPS) {
    return {
      error: `this chain of bots has passed ${SPACE_EVENT_MAX_HOPS} steps, so the event was not sent; report back to the user instead.`,
    };
  }
  const recorded = await recordSpaceEvent(
    deps.prisma,
    {
      spaceId: run.spaceId,
      botId: run.botId,
      userId: run.userId,
      topic: topic.data,
      payload: data.data,
      hop,
      runId: run.id,
      routineId: run.routineId ?? null,
      effectKey: input.effectKey,
    },
    {
      perMinute: spaceEventsPerMinute(),
      alsoInTransaction: (tx, event) =>
        deps.jobs.enqueueIn(
          tx,
          spaceEventDeliverJob(event.id, new Date(Date.now() + DELIVERY_BACKUP_DELAY_MS)),
        ),
    },
  );
  if (!recorded.ok) {
    return {
      error: `this Space already sent ${spaceEventsPerMinute()} events in the last minute. Nothing was sent; try again in a minute.`,
    };
  }
  const eventId = recorded.event.id;
  try {
    await deliverSpaceEvent(deps, eventId);
    await deps.jobs.cancel(spaceEventDeliverJobKey(eventId));
  } catch (error) {
    // Stored and owed: the backup job retries the delivery now instead of waiting.
    getLogger().warn("space_event.deliver_failed", { "space_event.id": eventId, error });
    await deps.jobs.enqueue(spaceEventDeliverJob(eventId, new Date()));
  }
  const event = `${recorded.event.prefix}.${topic.data}`;
  return recorded.replayed
    ? { ok: true, event, replayed: true, note: "Already sent in this turn." }
    : { ok: true, event };
}

/** Whether one of a routine's stored event triggers matches this event and its data. */
function routineHears(
  row: { id: string; spaceEvents: unknown },
  event: { botId: string; topic: string },
  read: ReturnType<typeof jsonRoutineEvent>,
): boolean {
  const parsed = RoutineSpaceEventsSchema.safeParse(row.spaceEvents);
  if (!parsed.success) {
    getLogger().warn("space_event.unreadable_trigger", { "routine.id": row.id });
    return false;
  }
  return parsed.data.some(
    (trigger: RoutineSpaceEvent) =>
      trigger.botId === event.botId &&
      trigger.topic === event.topic &&
      eventPassesFilter(trigger.where ? { where: trigger.where } : undefined, read),
  );
}

/**
 * Delivers a stored event to each of its owner's bots with an active routine listening for it, as
 * one message and run per bot, like a webhook: at most INBOUND_ROUTINE_MAX routines each, newest
 * first. Only routines of the person who owns the sending agent hear it, so one member's agent
 * never starts another's routines. Idempotent per event and bot, so the backup can repeat it.
 */
export async function deliverSpaceEvent(deps: SpaceEventDeps, eventId: string): Promise<number> {
  const event = await deps.prisma.spaceEvent.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      spaceId: true,
      botId: true,
      userId: true,
      prefix: true,
      topic: true,
      payload: true,
      hop: true,
      bot: { select: { name: true, userId: true } },
    },
  });
  // A bot handed to someone else no longer speaks for the person who sent this.
  if (!event || event.bot.userId !== event.userId) return 0;
  if (
    (await spacePaused(deps.prisma, event.spaceId)) ||
    (await accountDeactivated(deps.prisma, event.userId))
  )
    return 0;
  const listening = { array_contains: [{ botId: event.botId, topic: event.topic }] };
  const bots = await deps.prisma.bot.findMany({
    where: {
      spaceId: event.spaceId,
      userId: event.userId,
      archivedAt: null,
      routines: { some: { userId: event.userId, active: true, spaceEvents: listening } },
    },
    select: {
      id: true,
      spaceId: true,
      userId: true,
      conversationMode: true,
      thread: { select: { id: true } },
    },
  });
  const read = jsonRoutineEvent(event.payload);
  const prompt = formatSpaceEventPrompt({
    senderName: event.bot.name,
    event: `${event.prefix}.${event.topic}`,
    data: event.payload,
  });
  let started = 0;
  let failure: unknown;
  for (const bot of bots) {
    if (!bot.thread) continue;
    try {
      const threadId = await ownerChatThreadId(deps.prisma, { ...bot, thread: bot.thread });
      const candidates = await deps.prisma.routine.findMany({
        where: {
          botId: bot.id,
          spaceId: bot.spaceId,
          // The delivery runs as the bot's creator, so only their own routines may ride on it.
          ...inboundRoutineOwnerWhere(bot.userId, threadId),
          active: true,
          spaceEvents: listening,
        },
        select: {
          id: true,
          name: true,
          prompt: true,
          modelProvider: true,
          modelId: true,
          thinkingLevel: true,
          spaceEvents: true,
          memberUserId: true,
        },
        orderBy: { updatedAt: "desc" },
      });
      // Narrowed before the cap, so routines this event does not start never crowd out one it does.
      const routines = candidates
        .filter((routine) => routineHears(routine, event, read))
        .slice(0, INBOUND_ROUTINE_MAX);
      if (routines.length === 0) continue;
      const sent = await deliverInboundEvent(
        deps,
        { bot, threadId, memberUserId: isPrivateBot(bot) ? bot.userId : null },
        {
          prompt,
          routines,
          source: "event",
          idempotencyKey: event.id,
          ownerChat: true,
          hop: event.hop,
        },
      );
      if (!("ignored" in sent)) started += 1;
    } catch (error) {
      if (error instanceof SpaceDeletionInProgressError) return started;
      // One bot's failure must not keep the event from the others; the backup retries it.
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return started;
}
