import type { ConnectorProvider, JobPublisher, SecretStore } from "@rakazo/adapter-kit";
import { routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import type { ChatPreferencesPatch, RoutineWatch } from "@rakazo/contracts";
import { ROUTINE_NAME_MAX_LENGTH, RoutineWatchSchema, TimeZoneSchema } from "@rakazo/contracts";
import {
  ClientError,
  cronFromPreset,
  isOneShotRoutineCron,
  isOneShotRoutineCrons,
  nextCronDate,
  nextCronDateAcross,
  ONCE_ROUTINE_CRON,
  unevenInterval,
  wallClock,
  zonedDateTime,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  assertCanChangeBot,
  IsolationError,
  Prisma,
  runAsSystem,
  runAsSystemInTransaction,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { McpEventClient } from "../mcp/events/event-client.js";
import { mcpEventToolError, validateMcpRoutineEvent } from "../mcp/events/event-client.js";
import { inboundRoutineModelRefusal, saveInboundTrigger } from "../models/model-roles.js";
import {
  newRoutineEnd,
  routineEndError,
  routineEnded,
  routineEndFromText,
  routineEndInZone,
  runBeforeEnd,
} from "../routines/routine-end.js";
import { failurePausedRunErrors } from "../routines/routine-failure-pause.js";
import {
  postRoutineNotice,
  routineEditChange,
  routineEdited,
  routineNoticeTarget,
} from "../routines/routine-notice.js";
import { modelSafeWatchState } from "../routines/routine-restock-watch.js";
import type { RoutineEvents } from "../routines/routine-triggers.js";
import {
  hasRoutineEvents,
  NO_ROUTINE_EVENTS,
  resolveRoutineEvents,
  routineEventsView,
  routineTriggerListView,
  storeBotWebhookKey,
  storedRoutineEvents,
  toolEventsFromArg,
  withStoredWatchFilter,
} from "../routines/routine-triggers.js";
import {
  ROUTINE_CHAT_TRIGGER_NOTE,
  ROUTINE_WEBHOOK_SETUP_NOTE,
} from "../routines/routine-triggers.prompt.js";
import {
  firstWatchCheck,
  parseRoutineWatch,
  parseRoutineWatchState,
  validateRoutineWatch,
  watchWithInterval,
} from "../routines/routine-watch.js";
import { stableStringify } from "../routines/routine-watch-reading.js";
import { localDateTime } from "../runs/assembly/current-time.prompt.js";
import type { ScheduleUnit } from "./schedule-intervals.js";
import { intervalRangeError } from "./schedule-intervals.js";
import { describeRoutineTiming, routineChanges } from "./schedule-update-view.js";
import { mcpWatchEdit, scheduleWatch } from "./schedule-watch.js";
import { editText } from "./text-edits.js";

export { isOneShotRoutineCron, ONCE_ROUTINE_CRON };

export const SCHEDULE_TOOL_NAMES = new Set([
  "schedule_create",
  "schedule_list",
  "schedule_events",
  "schedule_update",
  "schedule_cancel",
]);

/** Routine runs may create, list, or cancel routines, but may not update them. */
export const ROUTINE_RUN_HIDDEN_TOOLS: ReadonlySet<string> = new Set(["schedule_update"]);

export function filterBuiltinToolsForRun<T extends { name: string }>(
  tools: T[],
  runTrigger: string,
): T[] {
  return runTrigger === "routine"
    ? tools.filter((tool) => !ROUTINE_RUN_HIDDEN_TOOLS.has(tool.name))
    : tools;
}

/** Keep cross-bot messaging thread-specific while exposing schedules in DMs and groups. */
export function filterBuiltinToolsForThread<T extends { name: string }>(
  tools: T[],
  groupId: string | null | undefined,
): T[] {
  return tools.filter(
    (tool) =>
      // In a group the room is the shared surface: hand the stage to a member
      // rather than starting a private thread off to one side.
      !groupId || tool.name !== "message_bot",
  );
}

export type ResolvedSchedule =
  | { ok: true; cron: string; nextRunAt: Date; oneShot: boolean }
  | { ok: false; error: string };

/**
 * Providers sometimes serialize omitted optional tool fields as null or an empty
 * string. Treat those values as absent, while preserving numeric zero so the
 * normal validation can reject an invalid zero interval/delay with a useful
 * error instead of reporting two schedule modes at once.
 */
export function isScheduleValueProvided(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value !== "string" || value.trim().length > 0;
}

/** The timing fields every schedule tool takes; only schedule_create also takes `watch`. */
export const SCHEDULE_TIMING_FIELDS = [
  "cron",
  "every",
  "unit",
  "runAt",
  "delayMinutes",
  "delaySeconds",
] as const;

/** A schedule tool call's timing arguments and `startAt`, before blanks are dropped. */
export function scheduleTimingArgs(args: Record<string, unknown>) {
  return {
    cron: args.cron,
    every: args.every,
    unit: args.unit,
    runAt: args.runAt,
    delayMinutes: args.delayMinutes,
    delaySeconds: args.delaySeconds,
    startAt: args.startAt,
  };
}

export function compactScheduleInput(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => isScheduleValueProvided(value)),
  );
}

export function resolveScheduleTiming(
  input: {
    cron?: unknown;
    every?: unknown;
    unit?: unknown;
    runAt?: unknown;
    delayMinutes?: unknown;
    delaySeconds?: unknown;
    startAt?: unknown;
  },
  timezone = "UTC",
): ResolvedSchedule {
  const hasRepeat =
    isScheduleValueProvided(input.cron) ||
    isScheduleValueProvided(input.every) ||
    isScheduleValueProvided(input.unit);
  const hasOneShot =
    isScheduleValueProvided(input.runAt) ||
    isScheduleValueProvided(input.delayMinutes) ||
    isScheduleValueProvided(input.delaySeconds);
  if (hasRepeat && hasOneShot) {
    return {
      ok: false,
      error: "Provide either a repeating schedule or a one-shot time, not both.",
    };
  }
  if (!hasRepeat && !hasOneShot) {
    return {
      ok: false,
      error:
        "Provide cron, every/unit for repeating schedules, or runAt/delayMinutes/delaySeconds for one-shot.",
    };
  }
  const hasCron = isScheduleValueProvided(input.cron);
  const hasInterval = isScheduleValueProvided(input.every) || isScheduleValueProvided(input.unit);
  if (hasCron && hasInterval) {
    return {
      ok: false,
      error: "Provide exactly one timing method: cron, or every and unit, not both.",
    };
  }

  if (hasOneShot && isScheduleValueProvided(input.startAt)) {
    return { ok: false, error: "startAt is only for repeating schedules." };
  }

  if (hasOneShot) {
    const oneShotFields = [input.runAt, input.delayMinutes, input.delaySeconds].filter(
      isScheduleValueProvided,
    );
    if (oneShotFields.length !== 1) {
      return {
        ok: false,
        error:
          "Provide exactly one of runAt, delayMinutes, or delaySeconds for a one-shot schedule.",
      };
    }
    let nextRunAt: Date;
    if (isScheduleValueProvided(input.delaySeconds)) {
      const delaySeconds = Number(input.delaySeconds);
      if (!Number.isFinite(delaySeconds) || delaySeconds < 0) {
        return { ok: false, error: "delaySeconds must be a non-negative number." };
      }
      nextRunAt = new Date(Date.now() + delaySeconds * 1_000);
    } else if (isScheduleValueProvided(input.delayMinutes)) {
      const delayMinutes = Number(input.delayMinutes);
      if (!Number.isFinite(delayMinutes) || delayMinutes < 0) {
        return { ok: false, error: "delayMinutes must be a non-negative number." };
      }
      nextRunAt = new Date(Date.now() + delayMinutes * 60_000);
    } else {
      const parsed = zonedDateTime(String(input.runAt), timezone);
      if (!parsed) return { ok: false, error: "runAt must be a valid ISO datetime." };
      nextRunAt = parsed;
    }
    if (Number.isNaN(nextRunAt.getTime())) {
      return { ok: false, error: "The delay is too far in the future." };
    }
    if (nextRunAt.getTime() <= Date.now()) {
      return { ok: false, error: `One-shot schedules must run in the future. ${nowIn(timezone)}` };
    }
    return { ok: true, cron: ONCE_ROUTINE_CRON, nextRunAt, oneShot: true };
  }

  // The first run is the first occurrence at or after startAt.
  let from = new Date();
  if (isScheduleValueProvided(input.startAt)) {
    const startAt = zonedDateTime(String(input.startAt), timezone);
    if (!startAt) return { ok: false, error: "startAt must be an ISO date or datetime." };
    if (startAt.getTime() < Date.now()) {
      return {
        ok: false,
        error: `startAt is in the past; omit it to start now. ${nowIn(timezone)}`,
      };
    }
    from = new Date(startAt.getTime() - 1);
  }

  if (hasCron) {
    const cron = String(input.cron).trim();
    if (!cron) return { ok: false, error: "cron must be a non-empty 5-field cron expression." };
    if (isOneShotRoutineCron(cron)) {
      return {
        ok: false,
        error: "Use runAt, delayMinutes, or delaySeconds for one-shot schedules.",
      };
    }
    const intervalError = validateRepeatingCron(cron);
    if (intervalError) return { ok: false, error: intervalError };
    try {
      const nextRunAt = nextCronDate(cron, from, timezone);
      return { ok: true, cron, nextRunAt, oneShot: false };
    } catch {
      return { ok: false, error: "cron must be a valid 5-field cron expression." };
    }
  }

  const every = Number(input.every);
  const unit = String(input.unit ?? "") as ScheduleUnit;
  if (!Number.isFinite(every) || every <= 0 || !Number.isInteger(every)) {
    return { ok: false, error: "every must be a positive whole number." };
  }
  if (unit === "seconds") {
    return { ok: false, error: "minimum interval is 1 minute" };
  }
  if (!["minutes", "hours", "days"].includes(unit)) {
    return { ok: false, error: 'unit must be "minutes", "hours", or "days".' };
  }
  if (unit === "minutes" && every < 1) {
    return { ok: false, error: "minimum interval is 1 minute" };
  }
  const rangeError = intervalRangeError(every, unit);
  if (rangeError) return { ok: false, error: rangeError };
  const cron = cronFromPreset({ freq: "Interval", n: every, unit });
  const intervalError = validateRepeatingCron(cron);
  if (intervalError) return { ok: false, error: intervalError };
  try {
    const nextRunAt = nextCronDate(cron, from, timezone);
    return { ok: true, cron, nextRunAt, oneShot: false };
  } catch {
    return { ok: false, error: "every/unit produced an invalid cron expression." };
  }
}

function nowIn(timezone: string): string {
  const now = new Date();
  return `It is now ${localDateTime(now, timezone) ?? now.toISOString()} in ${timezone}.`;
}

function withNow(error: string, timezone: string): string {
  return `${error} ${nowIn(timezone)}`;
}

export function toolRoutineEnd(
  value: string | undefined,
  timezone: string,
  timing: Parameters<typeof newRoutineEnd>[2],
): { endsAt: Date | null } | { error: string } {
  const end = newRoutineEnd(value, timezone, timing);
  return "error" in end ? { error: withNow(end.error, timezone) } : end;
}

function validateRepeatingCron(cron: string): string | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return "cron must be a 5-field cron expression.";
  const minuteExpr = parts[0] ?? "*";
  const step = /^\*\/(\d+)$/.exec(minuteExpr);
  if (step) {
    const n = Number(step[1]);
    if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
      return "minimum interval is 1 minute";
    }
  }
  return null;
}

export interface ScheduleToolDeps {
  mcpEvents?: Pick<McpEventClient, "validate">;
  connector?: ConnectorProvider;
  prisma: PrismaClient;
  events: ThreadEvents;
  jobs: JobPublisher;
  /** Where this server receives mail, if it does; an email trigger needs it. */
  inboundEmailDomain?: string;
  /** Holds the bot's webhook key, made when a routine first needs one. */
  secretStore?: Pick<SecretStore, "put" | "delete" | "isRemote">;
}

const ONE_SHOT_FIELDS = ["runAt", "delayMinutes", "delaySeconds"] as const;

function triggerSaveError(error: unknown) {
  if (error instanceof ClientError) return { error: error.message };
  throw error;
}

/**
 * The events a schedule tool's `on` asks for on `botId`'s routine, checked as the routine
 * editor checks them. A one-time schedule takes none: it is done once it ran.
 */
async function routineEventsFor(
  deps: Pick<ScheduleToolDeps, "prisma" | "inboundEmailDomain">,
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
  const { webhook, git, chat, email } = parsed.on;
  if (!webhook && !git && !chat && !email) return { ok: true, events: NO_ROUTINE_EVENTS };
  if (input.oneShot) return { error: "A one-time schedule takes no events (on)." };
  const bot = await deps.prisma.bot.findFirst({
    where: { id: input.botId, spaceId: input.spaceId, archivedAt: null },
    select: { id: true, userId: true, modelProvider: true },
  });
  if (!bot) return { error: "Bot not found." };
  const resolved = await resolveRoutineEvents(deps, bot, input.userId, parsed.on);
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
function webhookKeyStore(
  deps: Pick<ScheduleToolDeps, "secretStore">,
  events: RoutineEvents,
): { store?: NonNullable<ScheduleToolDeps["secretStore"]> } | { error: string } {
  if (!events.webhookEnabled && !events.githubEnabled) return {};
  if (!deps.secretStore) return { error: "Webhook keys are not available on this server." };
  return { store: deps.secretStore };
}

/** Make the bot's webhook key if a webhook or Git event needs one and it has none yet. */
async function ensureWebhookKey(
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
export function eventsResult(events: Parameters<typeof routineEventsView>[0]) {
  if (!hasRoutineEvents(events)) return {};
  return {
    on: routineEventsView(events),
    ...(events.webhookEnabled || events.githubEnabled ? { setup: ROUTINE_WEBHOOK_SETUP_NOTE } : {}),
    ...(events.messageProvider ? { chatNote: ROUTINE_CHAT_TRIGGER_NOTE } : {}),
  };
}

/** Whether a schedule names any timing, apart from a lone startAt. */
function hasScheduleTiming(schedule: Record<string, unknown>): boolean {
  return [...SCHEDULE_TIMING_FIELDS, "watch"].some((field) =>
    isScheduleValueProvided(schedule[field]),
  );
}

/** The user's saved timezone, so "every morning at 9" means their 9, not UTC's. */
export async function userTimeZone(prisma: PrismaClient, userId: string): Promise<string> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
  const timezone = user?.timezone;
  return timezone && TimeZoneSchema.safeParse(timezone).success ? timezone : "UTC";
}

/**
 * The account zone under a share lock, for an insert sharing this transaction: a
 * concurrent zone change either committed first (the fresh row starts in the new zone) or
 * waits for this transaction's lock, and the change then moves the fresh row too.
 */
async function sharedAccountZone(tx: Prisma.TransactionClient, userId: string): Promise<string> {
  const [row] = await tx.$queryRaw<
    Array<{ timezone: string | null }>
  >`SELECT timezone FROM "user" WHERE id = ${userId} FOR SHARE`;
  const timezone = row?.timezone;
  return timezone && TimeZoneSchema.safeParse(timezone).success ? timezone : "UTC";
}

/**
 * Save the account timezone and move the routines that took it: every routine of the user
 * whose zone is the previous account zone keeps its local schedule in the new one, exactly
 * as a schedule_update zone change keeps it. A routine pinned to another zone stays, and so
 * does one stored while the account had no zone, which may be pinned to UTC on purpose.
 * Clearing the zone (`null`) only clears the account: a routine cannot hold no zone.
 * `timezone` is the already-validated zone the caller wants saved; `other` holds the
 * preference fields that came in the same save, so they commit with it or not at all.
 */
export async function changeUserTimezone(
  deps: Pick<ScheduleToolDeps, "prisma" | "jobs"> & {
    events?: Pick<ThreadEvents, "publishSpaceChange">;
  },
  userId: string,
  timezone: string | null,
  other?: ChatPreferencesPatch & {
    locale?: string;
    botAvatarSet?: string;
    labs?: string[];
    marketingEmailOptOutAt?: Date | null;
  },
  resolveLabs?: (currentLabs: readonly string[]) => string[] | undefined,
): Promise<void> {
  const woken: { id: string; nextRunAt: Date }[] = [];
  const movedSpaces = new Set<string>();
  await deps.prisma.$transaction(async (tx) => {
    // The user's routines sit in every space they own one in, and a tenant scope only
    // sees its own space's rows, so the move runs as an explicit cross-space bypass.
    await runAsSystemInTransaction(tx, "move the user's routines in all their spaces", async () => {
      // The lock serializes overlapping zone saves: each reads the previous zone only
      // after the last save committed, so no routine keeps an intermediate zone.
      await tx.$queryRaw`SELECT id FROM "user" WHERE id = ${userId} FOR UPDATE`;
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { timezone: true, labs: true },
      });
      const nextLabs = user && resolveLabs ? resolveLabs(user.labs) : undefined;
      if (!user || (user.timezone === timezone && !other && nextLabs === undefined)) return;
      await tx.user.update({
        where: { id: userId },
        data: { timezone, ...other, ...(nextLabs === undefined ? {} : { labs: nextLabs }) },
      });
      if (user.timezone === timezone || !timezone || !user.timezone) return;
      // Lock the rows about to move, so a run firing meanwhile cannot advance one between
      // the read and the write: its claim lands after the commit and re-derives from the
      // moved schedule. The read takes only the locked ids: a routine inserted after the
      // locking snapshot is not locked here, and its creator read the zone under a share
      // lock this change waited for, so it already carries the new zone.
      const locked = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id FROM "routines" WHERE "userId" = ${userId} AND timezone = ${user.timezone} FOR UPDATE`;
      const routines = await tx.routine.findMany({
        where: { id: { in: locked.map((row) => row.id) }, userId, timezone: user.timezone },
        select: {
          id: true,
          spaceId: true,
          crons: true,
          timezone: true,
          nextRunAt: true,
          active: true,
          watch: true,
          endsAt: true,
        },
      });
      for (const routine of routines) movedSpaces.add(routine.spaceId);
      // Rows whose next run keeps its instant move their zone label in one write; only
      // the retimed ones need their own fenced update.
      const relabeled: string[] = [];
      for (const routine of routines) {
        const nextRunAt = nextRunAtAfterTimezoneMove(routine, timezone);
        const endsAt = routineEndInZone(routine.endsAt, routine.timezone, timezone);
        if (
          nextRunAt?.getTime() === routine.nextRunAt?.getTime() &&
          endsAt?.getTime() === routine.endsAt?.getTime()
        ) {
          relabeled.push(routine.id);
          continue;
        }
        // The zone and the timing it was computed from are part of the write, so a change
        // that slipped through anyway keeps its advance and the routine its old zone.
        const { count } = await tx.routine.updateMany({
          where: {
            id: routine.id,
            userId,
            timezone: user.timezone,
            nextRunAt: routine.nextRunAt,
          },
          data: { timezone, nextRunAt, endsAt },
        });
        if (count === 1 && routine.active && nextRunAt) {
          woken.push({ id: routine.id, nextRunAt });
        }
      }
      if (relabeled.length) {
        await tx.routine.updateMany({
          where: { id: { in: relabeled }, userId, timezone: user.timezone },
          data: { timezone },
        });
      }
    });
  });
  for (const spaceId of movedSpaces) await deps.events?.publishSpaceChange?.(spaceId, "routines");
  // Enqueue after the commit, like every routine write. The save is committed by now, so
  // a failing enqueue is logged instead of thrown: the reconciler repairs the missed
  // wake, and the caller keeps the successful save. Every wakeup is attempted.
  for (const routine of woken) {
    await deps.jobs
      .enqueue(routineWakeupJob(routine.id, routine.nextRunAt))
      .catch((error: unknown) => {
        getLogger().error("timezone move wakeup enqueue", error);
      });
  }
}

/**
 * The next run after a routine's zone moves with the account: an active repeat keeps its
 * local time in the new zone. Anything else keeps its pending instant — a one-shot is an
 * absolute time, a watch checks on its own interval, and a row with no crons has nothing
 * to retime.
 */
function nextRunAtAfterTimezoneMove(
  routine: {
    crons: string[];
    timezone: string;
    nextRunAt: Date | null;
    active: boolean;
    watch: unknown;
    endsAt: Date | null;
  },
  timezone: string,
): Date | null {
  if (
    !routine.active ||
    routineEnded(routine) ||
    routine.watch != null ||
    isOneShotRoutineCrons(routine.crons) ||
    routine.crons.length === 0
  ) {
    return routine.nextRunAt;
  }
  const due = routine.nextRunAt;
  if (routine.crons.length === 1) {
    let timing: Record<string, unknown> = { cron: routine.crons[0] };
    if (due && due.getTime() > Date.now()) {
      const moved = carriedRunAtForTimezone(
        routine.crons[0] ?? "",
        due,
        routine.timezone,
        timezone,
      );
      if (moved.carried) return moved.carried;
      if (moved.startAt) timing = { cron: routine.crons[0], startAt: moved.startAt };
    }
    const resolved = resolveScheduleTiming(timing, timezone);
    return resolved.ok ? resolved.nextRunAt : routine.nextRunAt;
  }
  // Several crons keep plain cron matches (their interval anchors are unknown), so the
  // pending occurrence's local time is carried the same way; a zone behind restarts from
  // when it was due, so no occurrence is skipped.
  if (due && due.getTime() > Date.now()) {
    const local = zonedDateTime(wallClock(due, routine.timezone), timezone);
    if (local && local.getTime() <= due.getTime()) {
      if (local.getTime() > Date.now()) return local;
      return nextCronDateAcross(routine.crons, new Date(), timezone) ?? routine.nextRunAt;
    }
    return (
      nextCronDateAcross(routine.crons, new Date(due.getTime() - 1), timezone) ?? routine.nextRunAt
    );
  }
  return nextCronDateAcross(routine.crons, new Date(), timezone) ?? routine.nextRunAt;
}

/** Each routine is an unattended model run, so a looping bot must not stack them. */
export const MAX_ACTIVE_ROUTINES_PER_BOT = 50;

/** Why the bot's active routines leave no room for one named `name`. */
async function activeRoutineConflict(
  prisma: PrismaClient,
  input: {
    spaceId: string;
    botId: string;
    threadId: string;
    memberUserId?: string | null;
    name: string;
  },
): Promise<string | undefined> {
  // The limit is the bot's, so members' private routines count though the caller can't see them.
  const active = await runAsSystem("bot active routine limit", () =>
    prisma.routine.findMany({
      where: { spaceId: input.spaceId, botId: input.botId, active: true },
      select: { id: true, name: true, threadId: true, memberUserId: true },
    }),
  );
  const sameName = active.find((row) => {
    const sameScope = input.memberUserId
      ? row.memberUserId === input.memberUserId
      : row.memberUserId === null && row.threadId === input.threadId;
    return sameScope && row.name.trim().toLowerCase() === input.name.toLowerCase();
  });
  if (sameName) {
    return `An active routine named "${sameName.name}" (${sameName.id}) is already scheduled. Do not create it again; update or cancel it to change it.`;
  }
  if (active.length >= MAX_ACTIVE_ROUTINES_PER_BOT) {
    return `This bot already has ${MAX_ACTIVE_ROUTINES_PER_BOT} active routines. Cancel one before adding another.`;
  }
  return undefined;
}

/** Persist and enqueue a bot routine that wakes in the originating thread. */
export async function createScheduleFromTool(
  deps: ScheduleToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    threadId: string;
    /** Made in a member's private chat: it runs there and stays theirs. */
    memberUserId?: string | null;
    target?: { botId: string; threadId: string };
    name: string;
    prompt: string;
    inChat?: boolean;
    timezone?: string;
    schedule: Record<string, unknown>;
    /** The tool's `on`: events that start the routine besides its timing, or instead of it. */
    on?: unknown;
    endAt?: string;
    endTimezone?: string;
  },
) {
  const routineBotId = input.target?.botId ?? input.botId;
  const routineThreadId = input.target?.threadId ?? input.threadId;
  if (typeof deps.prisma.bot?.findFirst === "function") {
    const bot = await deps.prisma.bot.findFirst({
      where: { id: routineBotId, spaceId: input.spaceId },
      select: { id: true, userId: true, conversationMode: true, access: true, spaceRole: true },
    });
    if (bot) {
      try {
        await assertCanChangeBot(
          deps.prisma,
          { spaceId: input.spaceId, userId: input.userId },
          bot,
          { ignorePrivateMode: true },
        );
      } catch (error) {
        if (error instanceof ClientError || error instanceof IsolationError) {
          return { error: error.message };
        }
        throw error;
      }
    }
  }
  const name = input.name.trim();
  const prompt = input.prompt.trim();
  if (!name) return { error: "name is required." };
  if (!prompt) return { error: "prompt is required." };

  const conflict = await activeRoutineConflict(deps.prisma, {
    spaceId: input.spaceId,
    botId: routineBotId,
    threadId: routineThreadId,
    memberUserId: input.memberUserId,
    name,
  });
  if (conflict) return { error: conflict };

  if (input.timezone !== undefined) {
    const parsedTimezone = TimeZoneSchema.safeParse(input.timezone);
    if (!parsedTimezone.success) {
      return { error: parsedTimezone.error.issues.map((issue) => issue.message).join("; ") };
    }
  }
  const resolvedEvents = await routineEventsFor(deps, {
    spaceId: input.spaceId,
    botId: routineBotId,
    userId: input.userId,
    on: input.on,
    oneShot: ONE_SHOT_FIELDS.some((field) => isScheduleValueProvided(input.schedule[field])),
  });
  if ("error" in resolvedEvents) return { error: resolvedEvents.error };
  const { events } = resolvedEvents;
  if (input.schedule.watch !== undefined) {
    return createWatchFromTool(deps, { ...input, name, prompt, events });
  }
  // Only events start it: no timing, so nothing to wake.
  const eventsOnly = hasRoutineEvents(events) && !hasScheduleTiming(input.schedule);
  if (eventsOnly && isScheduleValueProvided(input.schedule.startAt)) {
    return { error: "startAt is only for repeating schedules." };
  }
  // The timing is checked again at the insert, in the zone it is saved in; checking it here
  // first means a routine that cannot be saved makes no key.
  if ((events.webhookEnabled || events.githubEnabled) && (!eventsOnly || input.endAt)) {
    const zone = input.timezone ?? (await userTimeZone(deps.prisma, input.userId));
    const timing = eventsOnly ? null : resolveScheduleTiming(input.schedule, zone);
    if (timing && !timing.ok) return { error: timing.error };
    const end = toolRoutineEnd(input.endAt, zone, {
      crons: timing?.ok ? [timing.cron] : [],
      watch: null,
      nextRunAt: timing?.ok ? timing.nextRunAt : null,
      events: true,
    });
    if ("error" in end) return end;
  }
  const keyError = await ensureWebhookKey(
    deps,
    { spaceId: input.spaceId, botId: routineBotId, userId: input.userId },
    events,
  );
  if (keyError) return { error: keyError };
  // A named zone needs no coordination with a zone change. The account's zone is read
  // under a share lock in the same transaction as the insert, so the two cannot cross.
  let wakeAt: Date | undefined;
  const insertRoutine = (client: Pick<Prisma.TransactionClient, "routine">, timezone: string) => {
    const resolved: ResolvedSchedule = eventsOnly
      ? { ok: true, cron: "", nextRunAt: new Date(0), oneShot: false }
      : resolveScheduleTiming(input.schedule, timezone);
    if (!resolved.ok) return { error: resolved.error } as const;
    const endAt =
      input.endAt && input.endTimezone
        ? routineEndInZone(new Date(input.endAt), input.endTimezone, timezone)?.toISOString()
        : input.endAt;
    const end = toolRoutineEnd(endAt, timezone, {
      crons: eventsOnly ? [] : [resolved.cron],
      watch: null,
      nextRunAt: eventsOnly ? null : resolved.nextRunAt,
      events: hasRoutineEvents(events),
    });
    if ("error" in end) return { error: end.error } as const;
    wakeAt = eventsOnly ? undefined : resolved.nextRunAt;
    return client.routine.create({
      data: {
        spaceId: input.spaceId,
        botId: routineBotId,
        userId: input.userId,
        // A private routine finds its member's chat when it runs, rather than pinning one.
        threadId: input.memberUserId ? null : routineThreadId,
        memberUserId: input.memberUserId ?? null,
        name,
        prompt,
        crons: eventsOnly ? [] : [resolved.cron],
        timezone,
        notify: true,
        inChat: input.inChat ?? false,
        active: true,
        ...events,
        nextRunAt: eventsOnly ? null : resolved.nextRunAt,
        endsAt: end.endsAt,
      },
    });
  };
  const row = await saveInboundTrigger(
    deps.prisma,
    hasRoutineEvents(events)
      ? { userId: input.userId, spaceId: input.spaceId, botId: routineBotId }
      : null,
    async (tx) => insertRoutine(tx, input.timezone ?? (await sharedAccountZone(tx, input.userId))),
    input.timezone === undefined,
  ).catch(triggerSaveError);
  if ("error" in row) return { error: row.error };

  try {
    if (wakeAt) await deps.jobs.enqueue(routineWakeupJob(row.id, wakeAt));
  } catch {
    try {
      await deps.prisma.routine.delete({ where: { id: row.id } });
    } catch {
      // Do not soft-return while the row may still be active.
      await deps.prisma.routine.update({
        where: { id: row.id },
        data: { active: false, nextRunAt: null },
      });
    }
    return { error: "Could not schedule the reminder. Try again." };
  }

  try {
    await deps.events.append({
      spaceId: input.spaceId,
      threadId: routineThreadId,
      botId: routineBotId,
      type: "routine.created",
      payload: { name: row.name },
    });
  } catch {
    // Match routines.create: the reminder is live even if the thread signal fails.
  }
  await deps.events.publishSpaceChange?.(input.spaceId, "routines");
  await postRoutineNotice(deps, {
    ...routineNoticeTarget(row),
    change: "created",
    name: row.name,
    routine: { webhookEnabled: row.webhookEnabled, active: row.active },
  });

  return {
    ok: true as const,
    routineId: row.id,
    name: row.name,
    cron: row.crons[0],
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    oneShot: isOneShotRoutineCrons(row.crons),
    ...describeRoutineTiming(row),
    ...eventsResult(events),
  };
}

/** `schedule_create` tool arguments as createScheduleFromTool takes them. */
export function scheduleCreateFields(args: Record<string, unknown>) {
  return {
    name: String(args.name ?? ""),
    prompt: String(args.prompt ?? ""),
    inChat: args.inChat === true,
    timezone: args.timezone ? String(args.timezone) : undefined,
    schedule: compactScheduleInput({ ...scheduleTimingArgs(args), watch: args.watch }),
    on: isScheduleValueProvided(args.on) ? args.on : undefined,
    endAt: isScheduleValueProvided(args.endAt) ? String(args.endAt) : undefined,
  };
}

/**
 * What createScheduleFromTool refuses before it writes anything, apart from the watch checks
 * that need the bot's computer or tools. Checked before the approval gate as well, so a
 * routine that cannot be saved shows no approval card.
 */
export async function scheduleCreateError(
  deps: Pick<ScheduleToolDeps, "prisma" | "inboundEmailDomain">,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    threadId: string;
    memberUserId?: string | null;
  } & ReturnType<typeof scheduleCreateFields>,
): Promise<string | undefined> {
  const { prisma } = deps;
  const name = input.name.trim();
  if (!name) return "name is required.";
  if (!input.prompt.trim()) return "prompt is required.";
  const conflict = await activeRoutineConflict(prisma, { ...input, name });
  if (conflict) return conflict;
  if (input.timezone !== undefined) {
    const parsedTimezone = TimeZoneSchema.safeParse(input.timezone);
    if (!parsedTimezone.success) {
      return parsedTimezone.error.issues.map((issue) => issue.message).join("; ");
    }
  }
  const events = await routineEventsFor(deps, {
    ...input,
    oneShot: ONE_SHOT_FIELDS.some((field) => isScheduleValueProvided(input.schedule[field])),
  });
  if ("error" in events) return events.error;
  const timezone = async () => input.timezone ?? (await userTimeZone(prisma, input.userId));
  const endError = async (timing: { crons: string[]; watch: unknown; nextRunAt: Date | null }) => {
    if (input.endAt === undefined) return undefined;
    const zone = await timezone();
    const end = toolRoutineEnd(input.endAt, zone, {
      ...timing,
      events: hasRoutineEvents(events.events),
    });
    return "error" in end ? end.error : undefined;
  };
  if (input.schedule.watch !== undefined) {
    const parsed = scheduleWatch(input.schedule);
    if (!parsed.success) return parsed.error;
    return endError({ crons: [], watch: parsed.data, nextRunAt: firstWatchCheck() });
  }
  if (hasRoutineEvents(events.events) && !hasScheduleTiming(input.schedule)) {
    return isScheduleValueProvided(input.schedule.startAt)
      ? "startAt is only for repeating schedules."
      : endError({ crons: [], watch: null, nextRunAt: null });
  }
  const resolved = resolveScheduleTiming(input.schedule, await timezone());
  if (!resolved.ok) return resolved.error;
  return endError({ crons: [resolved.cron], watch: null, nextRunAt: resolved.nextRunAt });
}

/** A routine that runs when something changes, from `schedule_create` with `watch`. */
async function createWatchFromTool(
  deps: ScheduleToolDeps,
  input: {
    spaceId: string;
    botId: string;
    userId: string;
    threadId: string;
    memberUserId?: string | null;
    name: string;
    prompt: string;
    timezone?: string;
    schedule: Record<string, unknown>;
    events: RoutineEvents;
    endAt?: string;
  },
) {
  const parsed = scheduleWatch(input.schedule);
  if (!parsed.success) return { error: parsed.error };
  try {
    // Match routine editing's space boundary before creating unattended work.
    const bot = await deps.prisma.bot.findFirst({
      where: { id: input.botId, spaceId: input.spaceId, archivedAt: null },
      include: { computer: true },
    });
    if (!bot) return { error: "Bot not found." };
    if (parsed.data.kind === "mcp") await validateMcpRoutineEvent(deps, input, parsed.data);
    else await validateRoutineWatch(deps, parsed.data, input, bot.computer);
  } catch (error) {
    if (parsed.data.kind === "mcp") return { error: mcpEventToolError(error) };
    return { error: error instanceof Error ? error.message : "Invalid change trigger." };
  }
  const nextRunAt = firstWatchCheck();
  if ((input.events.webhookEnabled || input.events.githubEnabled) && input.endAt) {
    const zone = input.timezone ?? (await userTimeZone(deps.prisma, input.userId));
    const end = toolRoutineEnd(input.endAt, zone, {
      crons: [],
      watch: parsed.data,
      nextRunAt,
      events: true,
    });
    if ("error" in end) return end;
  }
  const keyError = await ensureWebhookKey(deps, input, input.events);
  if (keyError) return { error: keyError };
  // As with a timed routine, a defaulted zone is read under a share lock in the same
  // transaction as the insert, so a zone change cannot cross the creation.
  const insertWatch = (client: Pick<Prisma.TransactionClient, "routine">, timezone: string) => {
    const end = toolRoutineEnd(input.endAt, timezone, {
      crons: [],
      watch: parsed.data,
      nextRunAt,
      events: hasRoutineEvents(input.events),
    });
    if ("error" in end) return { error: end.error } as const;
    return client.routine.create({
      data: {
        spaceId: input.spaceId,
        botId: input.botId,
        userId: input.userId,
        threadId: input.memberUserId ? null : input.threadId,
        memberUserId: input.memberUserId ?? null,
        name: input.name,
        prompt: input.prompt,
        crons: [],
        timezone,
        notify: true,
        active: true,
        watch: parsed.data as Prisma.InputJsonValue,
        ...input.events,
        eventFilters: {
          ...input.events.eventFilters,
          ...(parsed.filter ? { watch: parsed.filter } : {}),
        },
        nextRunAt,
        endsAt: end.endsAt,
      },
    });
  };
  const row = await saveInboundTrigger(
    deps.prisma,
    hasRoutineEvents(input.events)
      ? { userId: input.userId, spaceId: input.spaceId, botId: input.botId }
      : null,
    async (tx) => insertWatch(tx, input.timezone ?? (await sharedAccountZone(tx, input.userId))),
    input.timezone === undefined,
  ).catch(triggerSaveError);
  if ("error" in row) return { error: row.error };
  try {
    await deps.jobs.enqueue(routineWakeupJob(row.id, nextRunAt));
  } catch {
    await deps.prisma.routine
      .update({ where: { id: row.id }, data: { active: false, nextRunAt: null } })
      .catch(() => undefined);
    return { error: "Could not start the watch. Try again." };
  }
  try {
    await deps.events.append({
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      type: "routine.created",
      payload: { name: row.name },
    });
  } catch {
    // The watch is live even if the thread signal fails.
  }
  await deps.events.publishSpaceChange?.(input.spaceId, "routines");
  await postRoutineNotice(deps, {
    ...routineNoticeTarget(row),
    change: "created",
    name: row.name,
    routine: { webhookEnabled: row.webhookEnabled, active: row.active },
  });
  return {
    ok: true as const,
    routineId: row.id,
    name: row.name,
    watch: { ...parsed.data, ...parsed.filter },
    ...(row.endsAt ? { endAt: describeRoutineTiming(row).endAt } : {}),
    note: `Takes a first reading now, then checks every ${parsed.data.everyMinutes} minutes and runs only when it changes.`,
    ...eventsResult(input.events),
  };
}

/**
 * List bot routines (every member's) from every chat. In a group, each says whether it posts
 * in that group (`inThisChat`), the only ones the group can change.
 */
export async function listSchedulesFromTool(
  deps: Pick<ScheduleToolDeps, "prisma">,
  input: {
    spaceId: string;
    botId: string;
    groupThreadId?: string;
    visible?: Prisma.RoutineWhereInput;
  },
) {
  const rows = await deps.prisma.routine.findMany({
    where: {
      spaceId: input.spaceId,
      botId: input.botId,
      ...(input.visible ? { AND: [input.visible] } : {}),
    },
    orderBy: { createdAt: "desc" },
  });
  const lastRunErrors = await failurePausedRunErrors(deps.prisma, rows);
  return {
    ...(input.groupThreadId ? { note: GROUP_LIST_NOTE } : {}),
    routines: rows.map((row) => ({
      routineId: row.id,
      name: row.name,
      prompt: row.prompt,
      crons: row.crons,
      inChat: row.inChat,
      active: row.active,
      ...(lastRunErrors.has(row.id) ? { lastRunError: lastRunErrors.get(row.id) } : {}),
      nextRunAt: row.nextRunAt?.toISOString() ?? null,
      oneShot: isOneShotRoutineCrons(row.crons),
      ...(row.modelProvider && row.modelId
        ? { model: { provider: row.modelProvider, id: row.modelId } }
        : {}),
      ...describeRoutineTiming(row),
      ...routineTriggerListView(row),
      ...(row.watch
        ? { lastCheck: modelSafeWatchState(parseRoutineWatchState(row.watchState)) }
        : {}),
      ...(input.groupThreadId ? { inThisChat: row.threadId === input.groupThreadId } : {}),
    })),
  };
}

const GROUP_LIST_NOTE =
  "inThisChat marks the routines this group chat can change; change the others from the bot's own chat.";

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

/**
 * The pending occurrence a timezone move keeps. A new timezone alone keeps the next run's
 * local time, so a start set for later holds. In a timezone behind, the first run is the
 * first one from when it was due (`startAt` restarts it there), so none is skipped. An
 * uneven step recurs from its last run: by its fixed gap, which no timezone moves, or by
 * local days, so it keeps its local time either way.
 */
function carriedRunAtForTimezone(
  cron: string,
  due: Date,
  fromTimezone: string,
  toTimezone: string,
): { carried: Date | null; startAt?: string } {
  const local = zonedDateTime(wallClock(due, fromTimezone), toTimezone);
  const step = unevenInterval(cron);
  if (step && step.unit !== "days") return { carried: due };
  if (local && (step || local.getTime() <= due.getTime())) {
    return { carried: local.getTime() > Date.now() ? local : null };
  }
  return { carried: null, startAt: due.toISOString() };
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
  if (
    !retime &&
    !watchChanged &&
    !edit.filters &&
    name === undefined &&
    prompt === undefined &&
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
    nextRunAt: nextRunAt?.toISOString() ?? null,
    oneShot: isOneShotRoutineCrons(crons),
    ...timing,
    ...(watch ? { everyMinutes: watch.everyMinutes } : {}),
    ...(input.watch !== undefined ? { watch: { ...watch, ...events.eventFilters.watch } } : {}),
    ...(eventsChanged || input.on !== undefined ? eventsResult(events) : {}),
    // An unchanged prompt is not echoed; an edited one appears only in `changes`, before and after.
    changes: routineChanges(
      {
        name: existing.name,
        prompt: existing.prompt,
        inChat: existing.inChat,
        active: existing.active,
        ...describeRoutineTiming(existing),
        everyMinutes: existingWatch?.everyMinutes,
        on: routineEventsView(existing),
      },
      {
        name: name ?? existing.name,
        prompt: prompt ?? existing.prompt,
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
  // Recheck the model and triggers together on activation. A rename alone can race a run.
  const patch = {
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
      ...(inChat === undefined ? {} : { inChat }),
      ...(timingChanged ? { crons, timezone, active, nextRunAt } : {}),
      ...(watchChanged && watch ? { watch: watch as Prisma.InputJsonValue } : {}),
      ...(edit.eventChanged ? { watchState: Prisma.DbNull } : {}),
      ...(eventsChanged ? events : {}),
      ...(endChanged ? { endsAt } : {}),
    },
  };
  const writeResult = await saveInboundTrigger(
    deps.prisma,
    active && hasRoutineEvents(events) ? existing : null,
    (tx) => tx.routine.updateMany(patch),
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
  await deps.events.publishSpaceChange?.(input.spaceId, "routines");

  if (timingChanged) {
    if (active && nextRunAt) await deps.jobs.enqueue(routineWakeupJob(existing.id, nextRunAt));
    else if (existing.active) await deps.jobs.cancel(routineJobKey(existing.id));
  }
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
      routine: { webhookEnabled: saved.webhookEnabled, active: saved.active },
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
  await deps.events.publishSpaceChange?.(input.spaceId, "routines");
  await deps.jobs.cancel(routineJobKey(existing.id));
  await postRoutineNotice(deps, {
    ...routineNoticeTarget(existing),
    change: "deleted",
    name: existing.name,
  });
  return { ok: true as const, routineId: existing.id, name: existing.name };
}

/** The watch a `schedule_create` call asks for, including JSON tool input. */
export function watchFromTool(value: unknown): RoutineWatch | undefined {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const parsed = RoutineWatchSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Creating unattended shell work requires explicit approval, including JSON tool input. */
export function commandWatchFromTool(value: unknown): string | undefined {
  const watch = watchFromTool(value);
  return watch?.kind === "command" ? watch.command : undefined;
}
