import type { JobPublisher, NormalizedAppTriggerEvent } from "@rakazo/adapter-kit";
import { RoutineSubscriptionsSchema } from "@rakazo/contracts";
import { routinesByBot, routinesMatchingAppTrigger } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { accountDeactivated, spacePaused } from "@rakazo/db";
import { checkInBackground } from "../routines/event-check-job.js";
import type { RoutineBatch, RoutineEventJudge } from "../routines/routine-event-check.js";
import { needsEventCheck, startRoutinesForEvents } from "../routines/routine-event-check.js";
import { linkedChatThread } from "../threads/linked-chat-thread.js";
import type { InboundDeliveryEvents } from "../webhooks/inbound-routines.js";
import { deliverWebhookEvent } from "../webhooks/inbound-routines.js";
import { formatAppTriggerPrompt } from "./app-triggers.prompt.js";

type AppEventDeps = {
  prisma: PrismaClient;
  events: InboundDeliveryEvents;
  jobs: Pick<JobPublisher, "enqueue">;
  eventJudge?: RoutineEventJudge;
};

/** The routines one connected-app event may start, for each bot that has any. */
async function appEventArrivals(deps: AppEventDeps, event: NormalizedAppTriggerEvent) {
  if (await accountDeactivated(deps.prisma, event.userId)) return [];
  if (await spacePaused(deps.prisma, event.spaceId)) return [];

  const matching = async (botId?: string) => {
    const rows = await deps.prisma.routine.findMany({
      where: {
        spaceId: event.spaceId,
        userId: event.userId,
        ...(botId ? { botId } : {}),
        active: true,
        bot: { userId: event.userId, archivedAt: null },
        subscriptions: { array_contains: [{ kind: "app" }] },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        botId: true,
        memberUserId: true,
        name: true,
        prompt: true,
        subscriptions: true,
        modelProvider: true,
        modelId: true,
        thinkingLevel: true,
      },
    });
    const parsed = rows.flatMap((row) => {
      const subs = RoutineSubscriptionsSchema.safeParse(row.subscriptions);
      return subs.success ? [{ ...row, subscriptions: subs.data }] : [];
    });
    return routinesMatchingAppTrigger(
      parsed,
      {
        provider: event.provider,
        app: event.app,
        event: event.event,
        accountId: event.accountId,
        ...(event.configHash !== undefined ? { configHash: event.configHash } : {}),
      },
      { text: event.summaryText, field: (name: string) => event.fields[name] },
    );
  };
  const byBot = routinesByBot(await matching());
  const prompt = formatAppTriggerPrompt(event);

  return [...byBot].map(([botId, matched]) => {
    const bot = { id: botId, spaceId: event.spaceId, userId: event.userId };
    return {
      bot,
      event: {
        source: "app_trigger" as const,
        key: event.idempotencyKey,
        payload: { app: event.app, event: event.event, data: event.payload },
      },
      routines: { matched, again: () => matching(botId) },
      start: async (batch: RoutineBatch<(typeof matched)[number]>) => {
        const chat = await linkedChatThread(deps.prisma, {
          botId,
          spaceId: event.spaceId,
          userId: event.userId,
        });
        if (!chat) return;
        await deliverWebhookEvent(
          deps,
          { bot, threadId: chat.id, memberUserId: chat.memberUserId },
          {
            ...batch,
            prompt,
            source: "app_trigger",
            idempotencyKey: event.idempotencyKey,
            ownerChat: true,
          },
        );
      },
    };
  });
}

async function arrivalsOf(deps: AppEventDeps, events: readonly NormalizedAppTriggerEvent[]) {
  const arrivals = [];
  for (const event of events) arrivals.push(...(await appEventArrivals(deps, event)));
  return arrivals;
}

/** Starts the routines of connected-app events; those that had an event already only wake again. */
export async function startAppEventRoutines(
  deps: AppEventDeps,
  events: readonly NormalizedAppTriggerEvent[],
): Promise<void> {
  await startRoutinesForEvents(deps, await arrivalsOf(deps, events));
}

/**
 * Takes the events of one connected-app webhook. Some senders wait 3 seconds or never send again,
 * so events that need a check are answered once their backup job is recorded.
 */
export async function receiveAppEvents(
  deps: AppEventDeps & { jobs: Pick<JobPublisher, "enqueue" | "cancel"> },
  events: readonly NormalizedAppTriggerEvent[],
): Promise<void> {
  const byOwner = new Map<string, NormalizedAppTriggerEvent[]>();
  for (const event of events) {
    const owner = JSON.stringify([event.spaceId, event.userId]);
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), event]);
  }
  for (const [owner, own] of byOwner) {
    const arrivals = await arrivalsOf(deps, own);
    const start = () => startRoutinesForEvents(deps, arrivals);
    const checks = arrivals.filter(needsEventCheck).length;
    if (!checks) {
      await start();
      continue;
    }
    await checkInBackground(
      deps,
      {
        owner: own[0]!,
        key: `app_trigger:${owner}:${own[0]!.idempotencyKey}`,
        stored: { kind: "app_trigger", events: own },
        checks,
      },
      start,
    );
  }
}
