import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import type { MessageBlock, SpaceEventDeliveries } from "@rakazo/contracts";
import { SPACE_EVENT_MAX_HOPS, SpaceEventTopicSchema } from "@rakazo/contracts";
import {
  eventPassesFilter,
  INBOUND_ROUTINE_MAX,
  jsonRoutineEvent,
  nextBotMessageHop,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  accountDeactivated,
  appendEventInTransaction,
  assertSpaceNotPaused,
  createThreadMessageInTransaction,
  isPrivateBot,
  recordSpaceEvent,
  SpaceDeletionInProgressError,
  spaceEventDataMaxBytes,
  spaceEventsPerMinute,
  spacePaused,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { currentBotMessageHop } from "../messaging/bot-messages.js";
import { storedBotEvents } from "../routines/routine-triggers.js";
import { ownerChatThreadId } from "../threads/linked-chat-thread.js";
import type { InboundEvents } from "../webhooks/inbound-delivery.js";
import { deliverInboundEvent, inboundRoutineOwnerWhere } from "../webhooks/inbound-delivery.js";
import { formatSpaceEventPrompt } from "./space-event.prompt.js";

type SpaceEventDeps = {
  prisma: PrismaClient;
  events: InboundEvents & Pick<ThreadEvents, "notify">;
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
  input: { topic: unknown; data: unknown; effectKey?: string; privateChat?: boolean },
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
  const perMinute = spaceEventsPerMinute();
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
      privateChat: input.privateChat,
    },
    {
      perMinute,
      alsoInTransaction: (tx, event) =>
        deps.jobs.enqueueIn(
          tx,
          spaceEventDeliverJob(event.id, new Date(Date.now() + DELIVERY_BACKUP_DELAY_MS)),
        ),
    },
  );
  if (!recorded.ok) {
    return {
      error: `this Space already sent ${perMinute} events in the last minute. Nothing was sent; try again in a minute.`,
    };
  }
  const eventId = recorded.event.id;
  const event = `${recorded.event.prefix}.${topic.data}`;
  const sent = recorded.replayed
    ? { ok: true as const, event, replayed: true as const, note: "Already sent in this turn." }
    : { ok: true as const, event };
  // A paused Space holds its work, so the backup job delivers this once the Space resumes.
  if (await spacePaused(deps.prisma, run.spaceId)) return sent;
  try {
    await deliverSpaceEvent(deps, eventId);
  } catch (error) {
    getLogger().warn("space_event.deliver_failed", { "space_event.id": eventId, error });
    // Stored and owed: the backup job retries the delivery now instead of waiting.
    await deps.jobs.enqueue(spaceEventDeliverJob(eventId, new Date()));
    return sent;
  }
  await bestEffort(
    "cancel a delivered event's backup job",
    deps.jobs.cancel(spaceEventDeliverJobKey(eventId)),
  );
  return sent;
}

/** The trigger this event starts the routine by, else the one it heard and passed over. */
function routineHearing(
  row: { id: string; spaceEvents: unknown },
  event: { botId: string; topic: string },
  read: ReturnType<typeof jsonRoutineEvent>,
) {
  const heard = storedBotEvents(row).filter(
    (trigger) => trigger.botId === event.botId && trigger.topic === event.topic,
  );
  const fired = heard.find((trigger) =>
    eventPassesFilter(trigger.where ? { where: trigger.where } : undefined, read),
  );
  return fired
    ? { fired: true, where: fired.where ?? null }
    : { fired: false, where: heard[0]?.where ?? null };
}

/** Idempotent per event and bot, so the backup job can repeat it. */
export async function deliverSpaceEvent(deps: SpaceEventDeps, eventId: string): Promise<void> {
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
      privateChat: true,
      runId: true,
      bot: { select: { name: true, userId: true, archivedAt: true } },
    },
  });
  if (!event) return;
  // A bot archived or handed to someone else no longer speaks for the person who sent this.
  if (
    event.bot.archivedAt ||
    event.bot.userId !== event.userId ||
    (await accountDeactivated(deps.prisma, event.userId))
  ) {
    await markDelivered(deps.prisma, event.id);
    return;
  }
  // Thrown, so a pause after the caller's check leaves the backup job to retry.
  await assertSpaceNotPaused(deps.prisma, event.spaceId);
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
      name: true,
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
  const name = `${event.prefix}.${event.topic}`;
  const deliveries: SpaceEventDeliveries = { fired: [], asleep: [] };
  const woken: { botId: string; botName: string }[] = [];
  let failure: unknown;
  for (const bot of bots) {
    // As with message_bot, a private chat reaches only bots that keep private chats, and a shared
    // chat only bots that don't.
    if (!bot.thread || event.privateChat !== isPrivateBot(bot)) continue;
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
      const hearings = candidates.map((routine) => ({
        routine,
        ...routineHearing(routine, event, read),
      }));
      // Narrowed before the cap, so routines this event does not start never crowd out one it does.
      const started = hearings.filter((hearing) => hearing.fired).slice(0, INBOUND_ROUTINE_MAX);
      for (const hearing of hearings) {
        if (hearing.fired && !started.includes(hearing)) continue;
        deliveries[hearing.fired ? "fired" : "asleep"].push({
          botId: bot.id,
          routineId: hearing.routine.id,
          where: hearing.where,
        });
      }
      const routines = started.map((hearing) => hearing.routine);
      if (routines.length === 0) continue;
      woken.push({ botId: bot.id, botName: bot.name });
      // Only a record for the chat: a receipt that fails to write never holds up the routines.
      await bestEffort(
        "post an event receipt",
        postEventReceipt(deps, {
          spaceId: bot.spaceId,
          threadId,
          botId: bot.id,
          nonce: `bot-event-received:${event.id}`,
          block: {
            kind: "bot_event_received",
            eventId: event.id,
            event: name,
            fromBotId: event.botId,
            fromBotName: event.bot.name,
          },
        }),
      );
      await deliverInboundEvent(
        deps,
        { bot, threadId, memberUserId: isPrivateBot(bot) ? bot.userId : null },
        {
          prompt,
          routines,
          source: "event",
          idempotencyKey: event.id,
          ownerChat: true,
          privateOnly: event.privateChat,
          hop: event.hop,
        },
      );
    } catch (error) {
      if (error instanceof SpaceDeletionInProgressError) return;
      // One bot's failure must not keep the event from the others; the backup retries it.
      failure ??= error;
    }
  }
  if (failure) throw failure;
  const senderThread = event.runId
    ? await deps.prisma.run.findUnique({ where: { id: event.runId }, select: { threadId: true } })
    : null;
  if (senderThread) {
    await bestEffort(
      "post an event receipt",
      postEventReceipt(deps, {
        spaceId: event.spaceId,
        threadId: senderThread.threadId,
        botId: event.botId,
        nonce: `bot-event-sent:${event.id}`,
        block: { kind: "bot_event_sent", eventId: event.id, event: name, toBots: woken },
      }),
    );
  }
  await markDelivered(deps.prisma, event.id, deliveries);
}

function markDelivered(prisma: PrismaClient, eventId: string, deliveries?: SpaceEventDeliveries) {
  return prisma.spaceEvent.update({
    where: { id: eventId },
    data: { deliveredAt: new Date(), ...(deliveries ? { deliveries } : {}) },
  });
}

/** Keyed by the event, so a repeated delivery never shows it twice. */
async function postEventReceipt(
  deps: SpaceEventDeps,
  input: { spaceId: string; threadId: string; botId: string; nonce: string; block: MessageBlock },
) {
  const blocks = [input.block];
  const seq = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${input.threadId} FOR UPDATE`;
    const shown = await tx.message.findUnique({
      where: { threadId_clientNonce: { threadId: input.threadId, clientNonce: input.nonce } },
      select: { id: true },
    });
    if (shown) return null;
    const message = await createThreadMessageInTransaction(tx, {
      threadId: input.threadId,
      botId: input.botId,
      role: "system",
      blocks,
      clientNonce: input.nonce,
    });
    const created = await appendEventInTransaction(tx, {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "system", blocks },
    });
    return created.seq;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (seq !== null) await deps.events.notify(input.threadId, seq);
}
