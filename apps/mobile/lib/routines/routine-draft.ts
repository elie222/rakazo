import type { Routine, RoutineEventWhere, RoutineSubscription, RpcInput } from "@rakazo/contracts";
import {
  filtersForActiveTriggers,
  routineEventTriggers,
  SpaceEventTopicSchema,
  subscriptionsFromLegacyRoutine,
} from "@rakazo/contracts";
import type { RoutineDraft } from "@rakazo/core";
import {
  cronFromPreset,
  DAY_MS,
  defaultArmRunAtLocal,
  draftFromRoutine,
  isOneShotRoutineCrons,
  ROUTINE_SCHEDULE_TIMES,
  routineCanEnd,
  routineComputerUpdate,
  routineDraftEndsAt,
  routineEndUpdate,
  routineEventTriggered,
  routineNeedsOneShotArm,
  routinePreferenceUpdate,
  routineSubscriptionUpdate,
  zonedDateTime,
} from "@rakazo/core";
import { dayOfUtcDate } from "../native/calendar-day";
import type { RoutineWebTrigger } from "./routine";
import { routineWebTriggers } from "./routine";

/** Raised when webhook key provisioning itself was refused, distinct from routine save denial. */
export class WebhookKeyForbiddenError extends Error {
  readonly code = "FORBIDDEN";
  constructor(cause?: unknown) {
    super("Only the bot's creator can set its webhook key.", { cause });
  }
}

type MobileSpaceEventDraft = {
  topic: string;
  contains?: string[];
  where?: RoutineEventWhere;
};

/** A day and a time of day such as "9:00 AM", in the routine's time zone. */
export type RoutineRunTime = { day: string; time: string };

/**
 * The editor's draft. A web-only trigger is left out until the person changes it here: a draft
 * turns any of them off, and can turn a webhook, Space event, or chat app on.
 */
export type MobileRoutineDraft = RoutineDraft &
  Partial<Pick<Routine, RoutineWebTrigger>> & {
    /** Set once the owner flips "Use my computer"; see Routine.useComputer. */
    useComputer?: boolean;
    /** When a one-time routine that never ran will run, once Active is on. */
    runAt?: RoutineRunTime;
    /** Space event subscriptions edited on mobile; undefined keeps whatever the routine already has. */
    spaceEvents?: MobileSpaceEventDraft[];
    /** External app push trigger subscriptions; undefined keeps whatever the routine already has. */
    appTriggers?: Array<Extract<RoutineSubscription, { kind: "app" }>>;
  };

export function routineSpaceEvents(
  routine: Pick<Routine, "subscriptions"> | null,
): MobileSpaceEventDraft[] {
  return (routine?.subscriptions ?? [])
    .filter((sub): sub is Extract<RoutineSubscription, { kind: "event" }> => sub.kind === "event")
    .map(({ topic, contains, where }) => ({
      topic,
      ...(contains ? { contains } : {}),
      ...(where ? { where } : {}),
    }));
}

export function routineAppTriggers(
  routine: Pick<Routine, "subscriptions"> | null,
): Array<Extract<RoutineSubscription, { kind: "app" }>> {
  return (routine?.subscriptions ?? []).filter(
    (sub): sub is Extract<RoutineSubscription, { kind: "app" }> => sub.kind === "app",
  );
}

function effectiveAppTriggers(
  draft: MobileRoutineDraft,
  source: Routine | null,
): Array<Extract<RoutineSubscription, { kind: "app" }>> {
  return draft.appTriggers ?? routineAppTriggers(source);
}

function effectiveSpaceEvents(
  draft: MobileRoutineDraft,
  source: Routine | null,
): MobileSpaceEventDraft[] {
  return draft.spaceEvents ?? routineSpaceEvents(source);
}

function validateSpaceEvents(
  events: readonly MobileSpaceEventDraft[],
): Array<Extract<RoutineSubscription, { kind: "event" }>> | null {
  const seen = new Set<string>();
  const out: Array<Extract<RoutineSubscription, { kind: "event" }>> = [];
  for (const item of events) {
    const parsed = SpaceEventTopicSchema.safeParse(item.topic);
    if (!parsed.success || seen.has(parsed.data)) return null;
    seen.add(parsed.data);
    out.push({
      kind: "event",
      topic: parsed.data,
      ...(item.contains?.length ? { contains: item.contains } : {}),
      ...(item.where && Object.keys(item.where).length ? { where: item.where } : {}),
    });
  }
  return out;
}

/** The routine as this draft would leave it, for the triggers mobile can't edit. */
export function routineWithDraftTriggers<R extends Pick<Routine, RoutineWebTrigger>>(
  routine: R,
  draft: MobileRoutineDraft,
): R {
  return {
    ...routine,
    ...(draft.webhookEnabled !== undefined ? { webhookEnabled: draft.webhookEnabled } : {}),
    ...(draft.githubEnabled === false ? { githubEnabled: false } : {}),
    ...(draft.messageProvider !== undefined ? { messageProvider: draft.messageProvider } : {}),
    ...(draft.watch === null ? { watch: null } : {}),
  };
}

const NO_WEB_TRIGGERS: Pick<Routine, RoutineWebTrigger> = {
  webhookEnabled: false,
  githubEnabled: false,
  messageProvider: null,
  watch: null,
};

/** The web-only triggers a draft would save: those of the routine it edits or copies, if any. */
export function draftWebTriggers(
  source: Routine | null,
  draft: MobileRoutineDraft,
): Pick<Routine, RoutineWebTrigger> {
  return routineWithDraftTriggers(source ?? NO_WEB_TRIGGERS, draft);
}

/** Whether something outside starts the routine the draft would save. */
export function routineDraftEventTriggered(
  draft: MobileRoutineDraft,
  source: Routine | null,
): boolean {
  const web = draftWebTriggers(source, draft);
  return (
    routineEventTriggered({
      webhookEnabled: web.webhookEnabled,
      githubEnabled: web.githubEnabled,
      messageProvider: web.messageProvider,
      emailSenders: draft.emailSenders,
    }) ||
    effectiveSpaceEvents(draft, source).length > 0 ||
    effectiveAppTriggers(draft, source).length > 0
  );
}

/** A one-shot is set up from chat with its run time; its schedule can't change here. */
export function routineScheduleLocked(routine: Routine | null): boolean {
  return Boolean(routine && isOneShotRoutineCrons(routine.crons));
}

/** A schedule time ("9:00 PM") as a 24-hour clock ("21:00"). */
function clockOf(time: string): string {
  const [minute = "", hour = ""] = cronFromPreset({ freq: "Every day", time }).split(" ");
  return `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
}

/** An hour from now, as on the web, moved up to the next time the menu offers. */
function defaultRunTime(timezone: string): RoutineRunTime {
  const [day = "", clock = ""] = defaultArmRunAtLocal(timezone).split("T");
  const time = ROUTINE_SCHEDULE_TIMES.find((item) => clockOf(item) >= clock);
  return time
    ? { day, time }
    : { day: dayOfUtcDate(new Date(Date.parse(day) + DAY_MS)), time: ROUTINE_SCHEDULE_TIMES[0] };
}

/** Paused before it ran, a one-time routine has no run time left. */
function needsRunTime(routine: Routine): boolean {
  return !routine.active && routineNeedsOneShotArm(routine, routine.crons);
}

/**
 * The draft Edit opens. A paused one-time routine that never ran also gets a run time, and its
 * switch opens the form with `turnOn`.
 */
export function routineEditDraft(routine: Routine, turnOn: boolean): MobileRoutineDraft {
  const draft = draftFromRoutine(routine);
  if (!needsRunTime(routine)) return draft;
  return { ...draft, active: turnOn, runAt: defaultRunTime(routine.timezone) };
}

function sameCrons(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((cron, index) => cron === b[index]);
}

/**
 * What an update would change, compared as the editor writes it. Web-only triggers are sent
 * only when changed here, and the routine's own model never is, so the server keeps them.
 */
function routineChanges(draft: MobileRoutineDraft, routine: Routine) {
  const crons = draft.schedules.map(cronFromPreset);
  // A schedule merely opened is not a change, even when the editor would spell it differently.
  const savedCrons = draftFromRoutine(routine).schedules.map(cronFromPreset);
  const name = draft.name !== routine.name ? draft.name.trim() : undefined;
  const prompt = draft.prompt !== routine.prompt ? draft.prompt.trim() : undefined;
  const savedEvents = routineSpaceEvents(routine);
  const nextEvents = effectiveSpaceEvents(draft, routine);
  const savedApps = routineAppTriggers(routine);
  const nextApps = effectiveAppTriggers(draft, routine);
  const eventsChanged =
    JSON.stringify(nextEvents) !== JSON.stringify(savedEvents) ||
    JSON.stringify(nextApps) !== JSON.stringify(savedApps);

  const effectiveLegacy = {
    webhookEnabled: draft.webhookEnabled ?? routine.webhookEnabled,
    githubEnabled: draft.githubEnabled ?? routine.githubEnabled,
    messageProvider:
      draft.messageProvider !== undefined ? draft.messageProvider : routine.messageProvider,
    emailSenders: draft.emailSenders,
    eventFilters:
      draft.messageProvider !== undefined && draft.messageProvider !== routine.messageProvider
        ? { ...routine.eventFilters, chat: undefined }
        : routine.eventFilters,
  };
  const triggersChanged =
    eventsChanged ||
    effectiveLegacy.webhookEnabled !== routine.webhookEnabled ||
    effectiveLegacy.githubEnabled !== routine.githubEnabled ||
    effectiveLegacy.messageProvider !== routine.messageProvider ||
    effectiveLegacy.emailSenders !== routine.emailSenders;
  const validatedEvents = triggersChanged ? validateSpaceEvents(nextEvents) : null;
  return {
    ...(name !== undefined ? { name } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(!routineScheduleLocked(routine) && !sameCrons(crons, savedCrons) ? { crons } : {}),

    ...(draft.active !== routine.active ? { active: draft.active } : {}),
    ...routinePreferenceUpdate(draft, routine),
    ...(validatedEvents
      ? routineSubscriptionUpdate(routine, [
          ...subscriptionsFromLegacyRoutine(effectiveLegacy),
          ...validatedEvents,
          ...nextApps,
        ])
      : {}),
    ...(draft.watch === null && routine.watch ? { watch: null } : {}),
    ...routineEndUpdate(
      routine,
      draft.endsOn,
      routineCanEnd(
        routineScheduleLocked(routine) ? routine.crons : crons,
        draft.watch !== null && routine.watch !== null,
        routineDraftEventTriggered(draft, routine),
      ),
    ),
    ...routineComputerUpdate(routine, {
      useComputer: draft.useComputer,
      name: name ?? routine.name,
      prompt: prompt ?? routine.prompt,
      eventTriggered: routineDraftEventTriggered(draft, routine),
    }),
  };
}

/** Whether there is anything to save: a change to the routine, or anything in a new one. */
export function routineDraftChanged(draft: MobileRoutineDraft, routine: Routine | null): boolean {
  if (!routine) {
    return Boolean(
      draft.name.trim() ||
        draft.prompt.trim() ||
        draft.schedules.length ||
        draft.emailSenders ||
        draft.webhookEnabled ||
        draft.messageProvider ||
        draft.spaceEvents?.length,
    );
  }
  if (
    (draft.spaceEvents !== undefined &&
      JSON.stringify(draft.spaceEvents) !== JSON.stringify(routineSpaceEvents(routine))) ||
    (draft.appTriggers !== undefined &&
      JSON.stringify(draft.appTriggers) !== JSON.stringify(routineAppTriggers(routine)))
  ) {
    return true;
  }
  return Object.keys(routineChanges(draft, routine)).length > 0;
}

export type RoutineSaveRequest =
  | { error: "name" | "prompt" | "trigger" | "topic" | "runAt" }
  | { create: RpcInput<"routines/create"> }
  | { update: RpcInput<"routines/update"> }
  | { unchanged: true };

/**
 * The create or update call for a draft. An update sends only what the draft changed, so a
 * stale draft never undoes a pause or edit made elsewhere since it opened.
 */
export function routineSaveRequest(
  draft: MobileRoutineDraft,
  routine: Routine | null,
  botId: string,
  /** The account's zone (or the device's when unset), for a new routine that isn't a copy. */
  timezone: string,
  /**
   * For a new routine started as a copy: the triggers and settings it keeps from it. Not its model,
   * which this editor can't change and the copier may not have connected.
   */
  copyOf: Routine | null = null,
): RoutineSaveRequest {
  const name = draft.name.trim();
  const prompt = draft.prompt.trim();
  if (!name) return { error: "name" };
  if (!prompt) return { error: "prompt" };
  const crons = draft.schedules.map(cronFromPreset);
  // Triggers this editor doesn't show still count; the email one counts as the draft has it.
  const source = routine ?? copyOf;
  const kept = source ? routineWithDraftTriggers(source, draft) : null;
  const otherTriggers = routineWebTriggers(draftWebTriggers(source, draft)).length > 0;
  const spaceEvents = effectiveSpaceEvents(draft, source);
  const appTriggers = effectiveAppTriggers(draft, source);
  const validatedSpaceEvents = validateSpaceEvents(spaceEvents);
  if (!validatedSpaceEvents) return { error: "topic" };
  if (
    !crons.length &&
    !draft.emailSenders &&
    !otherTriggers &&
    !validatedSpaceEvents.length &&
    !appTriggers.length
  ) {
    return { error: "trigger" };
  }
  if (!routine) {
    const zone = draft.timezone ?? timezone;
    const endsAt = routineDraftEndsAt(
      draft.endsOn,
      routineCanEnd(crons, Boolean(kept?.watch), routineDraftEventTriggered(draft, copyOf)),
      zone,
    );
    const eventFilters = kept
      ? filtersForActiveTriggers(
          kept.eventFilters,
          routineEventTriggers({
            ...kept,
            messageProvider:
              kept.messageProvider === source?.messageProvider ? kept.messageProvider : null,
            emailSenders: draft.emailSenders,
          }),
        )
      : undefined;
    const createLegacy = kept
      ? {
          webhookEnabled: kept.webhookEnabled,
          githubEnabled: kept.githubEnabled,
          messageProvider: kept.messageProvider,
          emailSenders: draft.emailSenders,
          eventFilters,
        }
      : {
          webhookEnabled: Boolean(draft.webhookEnabled),
          githubEnabled: false,
          messageProvider: draft.messageProvider ?? null,
          emailSenders: draft.emailSenders,
          eventFilters: {},
        };
    return {
      create: {
        botId,
        name,
        prompt,
        crons,
        timezone: zone,
        active: draft.active,
        sendToMessagingApp: draft.sendToMessagingApp,
        ...(endsAt ? { endsAt } : {}),
        notify: kept?.notify ?? true,
        subscriptions: [
          ...subscriptionsFromLegacyRoutine(createLegacy),
          ...validatedSpaceEvents,
          ...appTriggers,
        ],
        ...(kept
          ? {
              watch:
                kept.watch && eventFilters?.watch
                  ? { ...kept.watch, filter: eventFilters.watch }
                  : kept.watch,
              inChat: kept.inChat,
              ...(eventFilters?.watch ? { eventFilters: { watch: eventFilters.watch } } : {}),
            }
          : {}),
      },
    };
  }
  const update = routineChanges(draft, routine);
  // The server turns such a routine on only together with its run time.
  if (draft.active && needsRunTime(routine)) {
    const { runAt: picked } = draft;
    const runAt =
      picked && zonedDateTime(`${picked.day}T${clockOf(picked.time)}`, routine.timezone);
    if (!runAt || runAt.getTime() <= Date.now()) return { error: "runAt" };
    return { update: { routineId: routine.id, ...update, runAt: runAt.toISOString() } };
  }
  if (!Object.keys(update).length) return { unchanged: true };
  return { update: { routineId: routine.id, ...update } };
}
