import { routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import { ROUTINE_NAME_MAX_LENGTH, TimeZoneSchema } from "@rakazo/contracts";
import { isOneShotRoutineCrons, nextCronDateAcross, offsetDateTime } from "@rakazo/core";
import { Prisma } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { mcpEventToolError, validateMcpRoutineEvent } from "../../mcp/events/event-client.js";
import { inboundRoutineModelRefusal, saveInboundTrigger } from "../../models/model-roles.js";
import {
  routineEndError,
  routineEnded,
  routineEndFromText,
  routineEndInZone,
  runBeforeEnd,
} from "../../routines/routine-end.js";
import {
  postRoutineNotice,
  routineEditChange,
  routineEdited,
  routineNoticeTarget,
} from "../../routines/routine-notice.js";
import {
  hasRoutineEvents,
  routineEventsView,
  routineSubscriptionWriteData,
  storedRoutineEvents,
  withStoredWatchFilter,
} from "../../routines/routine-triggers.js";
import {
  firstWatchCheck,
  parseRoutineWatch,
  watchWithInterval,
} from "../../routines/routine-watch.js";
import {
  TRANSFERRED_WATCH_ERROR,
  transferredToolWatch,
  watchBinding,
} from "../../routines/routine-watch-binding.js";
import { stableStringify } from "../../routines/routine-watch-reading.js";
import {
  isScheduleValueProvided,
  resolveScheduleTiming,
  SCHEDULE_TIMING_FIELDS,
  withNow,
} from "../schedule-timing.js";
import type { ScheduleToolDeps } from "../schedule-tools.js";
import { describeRoutineTiming, routineChanges } from "../schedule-update-view.js";
import { mcpWatchEdit } from "../schedule-watch.js";
import { editText } from "../text-edits.js";
import {
  ensureWebhookKey,
  eventsResult,
  routineEventsFor,
  triggerSaveError,
  webhookKeyStore,
} from "./schedule-events.js";
import { carriedRunAtForTimezone } from "./schedule-timezone.js";

/**
 * Why a group run cannot find a routine. One the bot has outside the group (`where`, without the
 * group's thread) can be changed from the bot's own chat, which reaches all of its routines.
 */
async function groupNotFoundError(
  prisma: ScheduleToolDeps["prisma"],
  where: Prisma.RoutineWhereInput,
) {
  const elsewhere = await prisma.routine.findFirst({ where, select: { id: true } });
  return {
    error: elsewhere
      ? "That routine is not this group chat's. Change it from the bot's own chat."
      : "Schedule not found.",
  };
}

/** Steers away from cancel and recreate: a new command watch asks the user again. */
const WATCH_RETIME_ERROR =
  "This routine is a watch: it has no schedule or timezone. Change how often it checks with everyMinutes instead; do not cancel and recreate it.";

/**
 * Edit one of this bot's routines in place: name, prompt, whether it runs in its chat, timing
 * (with startAt), a watch's interval, or active.
 * Scoped like cancel, so another bot's or another thread's routine reads as not found.
 */
export async function updateScheduleFromTool(
  deps: ScheduleToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    /** The thread the change is announced in. */
    threadId: string;
    /** In a group, only that thread's routines. */
    scopeThreadId?: string;
    /** Only the routines this run's viewer may see. */
    visible?: Prisma.RoutineWhereInput;
    routineId: string;
    name?: string;
    prompt?: string;
    /** Changes to the stored prompt, in place of a whole new one. */
    promptEdits?: unknown;
    sendToMessagingApp?: boolean;
    inChat?: boolean;
    active?: boolean;
    timezone?: string;
    schedule: Record<string, unknown>;
    /** A watch's new check interval, in minutes. */
    everyMinutes?: unknown;
    watch?: unknown;
    /** Replaces the routine's events; an empty object removes them. */
    on?: unknown;
    endAt?: string;
    /**
     * The name and prompt an approval was shown against, each only when the call edits that
     * field. A row that moved since then conflicts instead of being overwritten, like an
     * instruction change.
     */
    expected?: { name?: string; prompt?: string };
  },
  /** A preview answers what the save would change, or its error, and writes nothing. */
  options: { preview?: boolean } = {},
) {
  const routineId = input.routineId.trim();
  if (!routineId) return { error: "routineId is required." };
  const name = input.name?.trim();
  let prompt = input.prompt?.trim();
  const editsPrompt = input.promptEdits !== undefined;
  if (editsPrompt && input.prompt !== undefined)
    return { error: "Send either prompt or promptEdits, not both." };
  if (input.name !== undefined && !name) return { error: "name cannot be empty." };
  if (name && name.length > ROUTINE_NAME_MAX_LENGTH)
    return { error: `name must be at most ${ROUTINE_NAME_MAX_LENGTH} characters.` };
  if (input.prompt !== undefined && !prompt) return { error: "prompt cannot be empty." };

  const scope = {
    spaceId: input.spaceId,
    botId: input.botId,
    ...(input.scopeThreadId ? { threadId: input.scopeThreadId } : {}),
    ...(input.visible ? { AND: [input.visible] } : {}),
  };
  const existing = await deps.prisma.routine.findFirst({
    where: { ...scope, id: routineId, bot: { archivedAt: null } },
  });
  if (!existing) {
    return input.scopeThreadId
      ? groupNotFoundError(deps.prisma, {
          spaceId: input.spaceId,
          botId: input.botId,
          id: routineId,
          bot: { archivedAt: null },
        })
      : { error: "Schedule not found." };
  }
  // An approval saw the row as it reads here; a field this call writes that moved since
  // conflicts rather than being overwritten, so the saved change is never different from the
  // one that was shown.
  if (input.expected?.name !== undefined && input.expected.name !== existing.name) {
    return { error: "The schedule changed while saving. Call schedule_list and try again." };
  }
  if (input.expected?.prompt !== undefined && input.expected.prompt !== existing.prompt) {
    return { error: "The schedule changed while saving. Call schedule_list and try again." };
  }
  // A routine runs with its owner's accounts, so only they change what it does; anyone may pause
  // or resume it, which keeps it theirs.
  if (
    existing.userId !== input.userId &&
    (input.name !== undefined ||
      input.prompt !== undefined ||
      editsPrompt ||
      input.sendToMessagingApp !== undefined ||
      input.inChat !== undefined ||
      input.timezone !== undefined ||
      input.on !== undefined ||
      input.endAt !== undefined ||
      input.everyMinutes !== undefined ||
      input.watch !== undefined ||
      Object.values(input.schedule).some(isScheduleValueProvided))
  ) {
    return {
      error:
        "Only the person who owns this routine can change it. You can still pause or resume it with active, or make the user their own copy with schedule_create.",
    };
  }

  if (editsPrompt) {
    const edited = editText(existing.prompt, input.promptEdits, "promptEdits", "the prompt");
    if (!edited.ok) return { error: edited.error };
    prompt = edited.text;
    if (!prompt.trim()) return { error: "prompt cannot be empty." };
    if (prompt === existing.prompt) return { error: "promptEdits change nothing." };
  }

  let timezone = existing.timezone;
  if (input.timezone !== undefined) {
    const parsed = TimeZoneSchema.safeParse(input.timezone);
    if (!parsed.success) {
      return { error: parsed.error.issues.map((issue) => issue.message).join("; ") };
    }
    timezone = parsed.data;
  }
  const end = routineEndFromText(input.endAt, timezone);
  if ("error" in end) return end;
  const endsAt =
    end.endsAt === undefined
      ? routineEndInZone(existing.endsAt, existing.timezone, timezone)
      : end.endsAt;
  const endChanged = endsAt?.getTime() !== existing.endsAt?.getTime();
  const hasTiming = SCHEDULE_TIMING_FIELDS.some((field) =>
    isScheduleValueProvided(input.schedule[field]),
  );
  const retime =
    hasTiming || isScheduleValueProvided(input.schedule.startAt) || timezone !== existing.timezone;
  const sendToMessagingApp =
    input.sendToMessagingApp === existing.sendToMessagingApp ? undefined : input.sendToMessagingApp;
  const inChat = input.inChat === existing.inChat ? undefined : input.inChat;
  const existingWatch = parseRoutineWatch(existing.watch);
  let watch = existingWatch;
  if (input.everyMinutes !== undefined) {
    const retimed = watchWithInterval(existingWatch, input.everyMinutes);
    if ("error" in retimed) return retimed;
    watch = retimed.watch;
  }
  const storedEvents = storedRoutineEvents(existing);
  const edit = mcpWatchEdit(input.watch, watch, storedEvents.eventFilters.watch);
  if ("error" in edit) return edit;
  watch = edit.watch;
  const watchChanged = stableStringify(watch) !== stableStringify(existingWatch);
  const savedWatch =
    watchChanged && watch?.kind === "tool" ? { ...watch, ...watchBinding(existing) } : watch;
  if (
    !retime &&
    !watchChanged &&
    !edit.filters &&
    name === undefined &&
    prompt === undefined &&
    sendToMessagingApp === undefined &&
    inChat === undefined &&
    input.active === undefined &&
    input.on === undefined &&
    input.endAt === undefined
  ) {
    return { error: "Nothing to update." };
  }
  if (retime && existing.watch != null) {
    return { error: WATCH_RETIME_ERROR };
  }
  if (inChat && existing.watch != null) {
    return { error: "A schedule that watches for changes runs alongside its chat." };
  }

  const active = input.active ?? existing.active;
  if (active && transferredToolWatch(existing.watch)) return { error: TRANSFERRED_WATCH_ERROR };
  let crons = existing.crons;
  let nextRunAt = existing.nextRunAt;
  let carried: Date | null = null;
  const oneShot = isOneShotRoutineCrons(existing.crons);
  if (retime) {
    let timing = input.schedule;
    if (!hasTiming) {
      // startAt or a new timezone alone keeps the current repeat.
      if (existing.crons.length !== 1 || oneShot) {
        return {
          error: oneShot
            ? "Give runAt to move a one-time schedule."
            : "Give cron or every/unit along with startAt or timezone.",
        };
      }
      const cron = existing.crons[0] ?? "";
      timing = { ...input.schedule, cron };
      const due = existing.nextRunAt;
      if (!isScheduleValueProvided(input.schedule.startAt) && due && due.getTime() > Date.now()) {
        const moved = carriedRunAtForTimezone(cron, due, existing.timezone, timezone);
        carried = moved.carried;
        if (moved.startAt) timing = { ...timing, startAt: moved.startAt };
      }
    }
    const resolved = resolveScheduleTiming(timing, timezone);
    if (!resolved.ok) return { error: resolved.error };
    crons = [resolved.cron];
    nextRunAt = carried ?? resolved.nextRunAt;
    if (routineEnded(existing)) nextRunAt = runBeforeEnd(nextRunAt, endsAt);
  } else if (active && (watchChanged || edit.filters)) {
    nextRunAt = firstWatchCheck();
  } else if (
    active &&
    !(existing.active && existing.nextRunAt) &&
    (!routineEnded(existing) || endChanged)
  ) {
    // Resuming: a watch checks right away, a repeat picks its next occurrence from now.
    if (existing.watch != null) nextRunAt = firstWatchCheck();
    else if (oneShot) {
      if (!existing.nextRunAt || existing.nextRunAt.getTime() <= Date.now()) {
        return { error: "This one-time schedule has no time left; give a new runAt." };
      }
    } else {
      const next = nextCronDateAcross(crons, new Date(), timezone);
      nextRunAt = routineEnded(existing) ? runBeforeEnd(next, endsAt) : next;
    }
  }
  if (!active) nextRunAt = null;

  let events = storedEvents;
  if (input.on !== undefined) {
    const resolved = await routineEventsFor(deps, {
      spaceId: input.spaceId,
      botId: input.botId,
      userId: input.userId,
      on: input.on,
      modelProvider: existing.modelProvider,
      oneShot: isOneShotRoutineCrons(crons),
    });
    if ("error" in resolved) return { error: resolved.error };
    events = withStoredWatchFilter(resolved.events, events);
  } else if (isOneShotRoutineCrons(crons) && hasRoutineEvents(events)) {
    return { error: "A one-time schedule takes no events; remove them with on {} first." };
  }
  if (input.on === undefined && input.active === true && hasRoutineEvents(events)) {
    const bot = await deps.prisma.bot.findFirst({
      where: { id: input.botId, spaceId: input.spaceId, archivedAt: null },
      select: { modelProvider: true },
    });
    if (!bot) return { error: "Bot not found." };
    const refusal = await inboundRoutineModelRefusal(
      deps.prisma,
      existing,
      existing.modelProvider ?? bot.modelProvider,
    );
    if (refusal) return { error: refusal };
  }
  if (edit.filters) {
    const { watch: _previous, ...otherFilters } = events.eventFilters;
    events = {
      ...events,
      eventFilters: edit.filters.watch
        ? { ...otherFilters, watch: edit.filters.watch }
        : otherFilters,
    };
  }
  if (crons.length === 0 && existing.watch == null && !hasRoutineEvents(events)) {
    return { error: "A routine needs a schedule or an event. Cancel it instead." };
  }
  const endError = routineEndError(
    { endsAt, crons, watch: existing.watch, nextRunAt, events: hasRoutineEvents(events) },
    {
      end: end.endsAt !== undefined && endChanged,
      nextRun: endChanged || nextRunAt?.getTime() !== existing.nextRunAt?.getTime(),
    },
  );
  if (endError) return { error: withNow(endError, timezone) };
  const eventsChanged =
    Boolean(edit.filters) ||
    JSON.stringify(routineEventsView(events)) !== JSON.stringify(routineEventsView(existing));
  const timing = describeRoutineTiming({ crons, timezone, nextRunAt, endsAt });
  const result = {
    ok: true as const,
    routineId: existing.id,
    name: name ?? existing.name,
    active,
    crons,
    nextRunAt: nextRunAt ? offsetDateTime(nextRunAt, timezone) : null,
    oneShot: isOneShotRoutineCrons(crons),
    ...timing,
    ...(watch ? { everyMinutes: watch.everyMinutes } : {}),
    ...(input.watch !== undefined ? { watch: { ...watch, ...events.eventFilters.watch } } : {}),
    ...(eventsChanged || input.on !== undefined ? eventsResult(events, { active }) : {}),
    // An unchanged prompt is not echoed; an edited one appears only in `changes`, before and after.
    changes: routineChanges(
      {
        name: existing.name,
        prompt: existing.prompt,
        sendToMessagingApp: existing.sendToMessagingApp,
        inChat: existing.inChat,
        active: existing.active,
        ...describeRoutineTiming(existing),
        everyMinutes: existingWatch?.everyMinutes,
        on: routineEventsView(existing),
      },
      {
        name: name ?? existing.name,
        prompt: prompt ?? existing.prompt,
        sendToMessagingApp: sendToMessagingApp ?? existing.sendToMessagingApp,
        inChat: inChat ?? existing.inChat,
        active,
        ...timing,
        everyMinutes: watch?.everyMinutes,
        on: routineEventsView(events),
      },
    ),
  };
  // Everything above is a check or a read, so a preview stops here, short of each write, with
  // the answer the save would give: a card built from it can only show a change the save makes.
  if (options.preview) {
    // The save makes the bot's webhook key for the events a call sets, and answers when it cannot.
    if (input.on === undefined) return result;
    const key = webhookKeyStore(deps, events);
    return "error" in key ? { error: key.error } : result;
  }
  if (edit.eventChanged && watch) {
    try {
      await validateMcpRoutineEvent(deps, input, watch);
    } catch (error) {
      return { error: mcpEventToolError(error) };
    }
  }
  // Events the bot sends were checked against the bot's creator, so their key is made even when
  // they match what is saved: a routine saved elsewhere may have none.
  if (input.on !== undefined) {
    const keyError = await ensureWebhookKey(
      deps,
      { spaceId: input.spaceId, botId: input.botId, userId: input.userId },
      events,
    );
    if (keyError) return { error: keyError };
  }
  const timingChanged =
    retime ||
    watchChanged ||
    Boolean(edit.filters) ||
    endChanged ||
    active !== existing.active ||
    nextRunAt?.getTime() !== existing.nextRunAt?.getTime();

  const expectedPrompt = editsPrompt ? existing.prompt : input.expected?.prompt;

  // The owner is part of the write, so a routine that changed hands since the read is left alone.
  // A name or prompt edit writes only those fields, so a run claimed meanwhile keeps its advance;
  // a timing edit applies only if no run advanced the routine since the read.
  const change = {
    where: {
      ...scope,
      userId: existing.userId,
      id: existing.id,
      bot: { archivedAt: null },
      ...(timingChanged || eventsChanged
        ? { updatedAt: existing.updatedAt, modelProvider: existing.modelProvider }
        : {}),
      ...(timingChanged ? { active: existing.active, nextRunAt: existing.nextRunAt } : {}),
      // A watch added since the read keeps its routine alongside the chat; a new interval applies
      // only to the watch it was read with.
      ...(inChat ? { watch: { equals: Prisma.DbNull } } : {}),
      ...(watchChanged || edit.filters
        ? { watch: { equals: existing.watch as Prisma.InputJsonValue } }
        : {}),
      ...(edit.filters
        ? { eventFilters: { equals: existing.eventFilters as Prisma.InputJsonValue } }
        : {}),
      ...(input.expected?.name !== undefined ? { name: input.expected.name } : {}),
      ...(expectedPrompt !== undefined ? { prompt: expectedPrompt } : {}),
    },
    data: {
      ...(name === undefined ? {} : { name }),
      ...(prompt === undefined ? {} : { prompt }),
      ...(sendToMessagingApp === undefined ? {} : { sendToMessagingApp }),
      ...(inChat === undefined ? {} : { inChat }),
      ...(timingChanged ? { crons, timezone, active, nextRunAt } : {}),
      ...(watchChanged && savedWatch ? { watch: savedWatch as Prisma.InputJsonValue } : {}),
      ...(edit.eventChanged ? { watchState: Prisma.DbNull } : {}),
      ...(eventsChanged ? routineSubscriptionWriteData(events) : {}),
      ...(endChanged ? { endsAt } : {}),
    },
  } satisfies Prisma.RoutineUpdateManyArgs;
  // Keep the model check, timing change and wakeup in the same transaction.
  const writeResult = await saveInboundTrigger(
    deps.prisma,
    active && hasRoutineEvents(events) ? existing : null,
    async (tx) => {
      const updated = await tx.routine.updateMany(change);
      if (!updated.count || !timingChanged) return updated;
      if (active && nextRunAt)
        await deps.jobs.enqueueIn(tx, routineWakeupJob(existing.id, nextRunAt));
      else if (existing.active) await deps.jobs.cancelIn(tx, routineJobKey(existing.id));
      return updated;
    },
    timingChanged,
  ).catch(triggerSaveError);
  if ("error" in writeResult) return writeResult;
  if (writeResult.count === 0) {
    return {
      error:
        timingChanged || input.expected || editsPrompt
          ? "The schedule changed while saving. Call schedule_list and try again."
          : "Schedule not found.",
    };
  }
  if (
    deps.appTriggers &&
    (storedEvents.appSubscriptions?.length || events.appSubscriptions?.length)
  ) {
    await bestEffort(
      "reconcile app triggers after schedule_update",
      deps.appTriggers.reconcileForOwner(input.spaceId, existing.userId),
    );
  }
  await deps.events.publishSpaceChange?.(input.spaceId, "routines");

  try {
    await deps.events.append({
      spaceId: input.spaceId,
      threadId: existing.threadId ?? input.threadId,
      botId: input.botId,
      type: "routine.updated",
      payload: { routineId: existing.id, active },
    });
  } catch {
    // The change is saved even if the thread signal fails.
  }
  const saved = {
    ...existing,
    ...(name === undefined ? {} : { name }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(sendToMessagingApp === undefined ? {} : { sendToMessagingApp }),
    ...(inChat === undefined ? {} : { inChat }),
    ...(timingChanged ? { crons, timezone, active, nextRunAt } : {}),
    ...(watchChanged ? { watch } : {}),
    ...(eventsChanged ? events : {}),
    endsAt,
  };
  if (routineEdited(existing, saved)) {
    await postRoutineNotice(deps, {
      ...routineNoticeTarget(existing),
      change: routineEditChange(existing, saved),
      name: saved.name,
      routine: {
        webhookEnabled: saved.webhookEnabled,
        githubEnabled: saved.githubEnabled,
        active: saved.active,
      },
    });
  }

  return result;
}

/** Cancel a bot routine, optionally restricted to the current group thread. */
export async function cancelScheduleFromTool(
  deps: ScheduleToolDeps,
  input: {
    spaceId: string;
    botId: string;
    /** In a group, only that thread's routines. */
    threadId?: string;
    visible?: Prisma.RoutineWhereInput;
    routineId?: string;
    name?: string;
  },
) {
  const routineId = input.routineId?.trim();
  const name = input.name?.trim();
  if (!routineId && !name) {
    return { error: "Provide routineId or the exact schedule name to cancel." };
  }

  const scope = {
    spaceId: input.spaceId,
    botId: input.botId,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.visible ? { AND: [input.visible] } : {}),
  };
  if (!routineId && (await deps.prisma.routine.count({ where: { ...scope, name: name! } })) > 1) {
    return { error: `More than one schedule is named "${name}". Pass routineId instead.` };
  }
  const existing = await deps.prisma.routine.findFirst({
    where: { ...scope, ...(routineId ? { id: routineId } : { name: name! }) },
  });
  if (!existing) {
    return input.threadId
      ? groupNotFoundError(deps.prisma, {
          spaceId: input.spaceId,
          botId: input.botId,
          ...(routineId ? { id: routineId } : { name: name! }),
        })
      : { error: "Schedule not found." };
  }

  // The scope is part of the delete, so the routine cannot change hands between the read and it.
  const { count } = await deps.prisma.routine.deleteMany({ where: { ...scope, id: existing.id } });
  if (count === 0) return { error: "Schedule not found." };
  if (deps.appTriggers && storedRoutineEvents(existing).appSubscriptions?.length) {
    await bestEffort(
      "reconcile app triggers after schedule_cancel",
      deps.appTriggers.reconcileForOwner(input.spaceId, existing.userId),
    );
  }
  await deps.events.publishSpaceChange?.(input.spaceId, "routines");
  await deps.jobs.cancel(routineJobKey(existing.id));
  await postRoutineNotice(deps, {
    ...routineNoticeTarget(existing),
    change: "deleted",
    name: existing.name,
  });
  return { ok: true as const, routineId: existing.id, name: existing.name };
}
