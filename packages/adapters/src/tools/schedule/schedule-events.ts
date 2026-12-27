import { ClientError } from "@rakazo/core";
import { inboundRoutineModelRefusal } from "../../models/model-roles.js";
import type { RoutineEvents } from "../../routines/routine-triggers.js";
import {
  hasRoutineEvents,
  NO_ROUTINE_EVENTS,
  resolveRoutineEvents,
  routineEventsView,
  storeBotWebhookKey,
  toolEventsFromArg,
} from "../../routines/routine-triggers.js";
import {
  ROUTINE_CHAT_TRIGGER_NOTE,
  ROUTINE_WEBHOOK_SETUP_NOTE,
} from "../../routines/routine-triggers.prompt.js";
import type { ScheduleToolDeps } from "../schedule-tools.js";

export function triggerSaveError(error: unknown) {
  if (error instanceof ClientError) return { error: error.message };
  throw error;
}

/**
 * The events a schedule tool's `on` asks for on `botId`'s routine, checked as the routine
 * editor checks them. A one-time schedule takes none: it is done once it ran.
 */
export async function routineEventsFor(
  deps: Pick<ScheduleToolDeps, "prisma" | "inboundEmailDomain" | "appTriggers">,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    on: unknown;
    oneShot: boolean;
    modelProvider?: string | null;
  },
): Promise<{ ok: true; events: RoutineEvents } | { error: string }> {
  if (input.on === undefined) return { ok: true, events: NO_ROUTINE_EVENTS };
  const parsed = toolEventsFromArg(input.on);
  if ("error" in parsed) return parsed;
  const { webhook, git, chat, email, spaceEvents = [], appEvents = [] } = parsed.on;
  if (!webhook && !git && !chat && !email && spaceEvents.length === 0 && appEvents.length === 0) {
    return { ok: true, events: NO_ROUTINE_EVENTS };
  }
  if (input.oneShot) return { error: "A one-time schedule takes no events (on)." };
  const bot = await deps.prisma.bot.findFirst({
    where: { id: input.botId, spaceId: input.spaceId, archivedAt: null },
    select: { id: true, userId: true, modelProvider: true },
  });
  if (!bot) return { error: "Bot not found." };
  const resolved = await resolveRoutineEvents(
    deps,
    { ...bot, spaceId: input.spaceId },
    input.userId,
    parsed.on,
  );
  if ("error" in resolved) return resolved;
  const refusal = await inboundRoutineModelRefusal(
    deps.prisma,
    input,
    input.modelProvider ?? bot.modelProvider,
  );
  return refusal ? { error: refusal } : resolved;
}

/**
 * The store the bot's webhook key is made in for events that need one: none when they need none,
 * or why there is none. Read only, so a preview answers the same as the save.
 */
export function webhookKeyStore(
  deps: Pick<ScheduleToolDeps, "secretStore">,
  events: RoutineEvents,
): { store?: NonNullable<ScheduleToolDeps["secretStore"]> } | { error: string } {
  if (!events.some((sub) => sub.kind === "webhook" || sub.kind === "git")) return {};
  if (!deps.secretStore) return { error: "Webhook keys are not available on this server." };
  return { store: deps.secretStore };
}

/** Make the bot's webhook key if a webhook or Git event needs one and it has none yet. */
export async function ensureWebhookKey(
  deps: Pick<ScheduleToolDeps, "prisma" | "secretStore">,
  input: { spaceId: string; botId: string; userId: string },
  events: RoutineEvents,
): Promise<string | undefined> {
  const key = webhookKeyStore(deps, events);
  if ("error" in key) return key.error;
  if (!key.store) return undefined;
  // The result is the key; dropped here, so it never reaches the run, its result or a log.
  await storeBotWebhookKey(
    { prisma: deps.prisma, secretStore: key.store },
    { id: input.botId, spaceId: input.spaceId, userId: input.userId },
    {
      operationId: "schedule.webhookKey",
      traceId: "schedule.webhookKey",
      spaceId: input.spaceId,
      userId: input.userId,
      botId: input.botId,
      signal: new AbortController().signal,
    },
    { replace: false },
  );
  return undefined;
}

/** What a created or changed routine's events tell the bot. */
export function eventsResult(
  events: Parameters<typeof routineEventsView>[0],
  options: { active?: boolean } = {},
) {
  if (!hasRoutineEvents(events)) return {};
  const active = options.active ?? true;
  return {
    on: routineEventsView(events),
    ...(active && events.some((sub) => sub.kind === "webhook" || sub.kind === "git")
      ? { setup: ROUTINE_WEBHOOK_SETUP_NOTE }
      : {}),
    ...(events.some((sub) => sub.kind === "chat") ? { chatNote: ROUTINE_CHAT_TRIGGER_NOTE } : {}),
  };
}
