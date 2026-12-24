import type {
  ConnectorProvider,
  JobPublisher,
  ProductAnalytics,
  SecretStore,
} from "@rakazo/adapter-kit";
import { routineWakeupJob } from "@rakazo/adapter-kit";
import type { RoutineWatch } from "@rakazo/contracts";
import { RoutineWatchSchema, TimeZoneSchema } from "@rakazo/contracts";
import {
  ClientError,
  isOneShotRoutineCron,
  isOneShotRoutineCrons,
  ONCE_ROUTINE_CRON,
  offsetDateTime,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { assertCanChangeBot, IsolationError, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { McpEventClient } from "../mcp/events/event-client.js";
import { mcpEventToolError, validateMcpRoutineEvent } from "../mcp/events/event-client.js";
import { saveInboundTrigger } from "../models/model-roles.js";
import { newRoutineEnd, routineEndInZone } from "../routines/routine-end.js";
import { failurePausedRunErrors } from "../routines/routine-failure-pause.js";
import { postRoutineNotice, routineNoticeTarget } from "../routines/routine-notice.js";
import { modelSafeWatchState } from "../routines/routine-restock-watch.js";
import type { RoutineEvents } from "../routines/routine-triggers.js";
import {
  captureRoutineCreated,
  hasRoutineEvents,
  routineSubscriptionWriteData,
  routineTriggerListView,
} from "../routines/routine-triggers.js";
import {
  firstWatchCheck,
  parseRoutineWatchState,
  validateRoutineWatch,
} from "../routines/routine-watch.js";
import {
  ensureWebhookKey,
  eventsResult,
  routineEventsFor,
  triggerSaveError,
} from "./schedule/schedule-events.js";
import { sharedAccountZone, userTimeZone } from "./schedule/schedule-timezone.js";
import type { ResolvedSchedule } from "./schedule-timing.js";
import {
  compactScheduleInput,
  isScheduleValueProvided,
  resolveScheduleTiming,
  SCHEDULE_TIMING_FIELDS,
  scheduleTimingArgs,
  withNow,
} from "./schedule-timing.js";
import { describeRoutineTiming } from "./schedule-update-view.js";
import { scheduleWatch } from "./schedule-watch.js";

export { eventsResult } from "./schedule/schedule-events.js";
export { changeUserTimezone, userTimeZone } from "./schedule/schedule-timezone.js";
export { cancelScheduleFromTool, updateScheduleFromTool } from "./schedule/schedule-update.js";

export {
  compactScheduleInput,
  isOneShotRoutineCron,
  isScheduleValueProvided,
  ONCE_ROUTINE_CRON,
  offsetDateTime,
  resolveScheduleTiming,
  SCHEDULE_TIMING_FIELDS,
  scheduleTimingArgs,
};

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

export function toolRoutineEnd(
  value: string | undefined,
  timezone: string,
  timing: Parameters<typeof newRoutineEnd>[2],
): { endsAt: Date | null } | { error: string } {
  const end = newRoutineEnd(value, timezone, timing);
  return "error" in end ? { error: withNow(end.error, timezone) } : end;
}

export interface ScheduleToolDeps {
  mcpEvents?: Pick<McpEventClient, "validate">;
  connector?: ConnectorProvider;
  prisma: PrismaClient;
  events: ThreadEvents;
  jobs: JobPublisher;
  /** Where this server receives mail, if it does; an email trigger needs it. */
  inboundEmailDomain?: string;
  /** External app push triggers for validating and reconciling `on.app` routines. */
  appTriggers?: {
    getProvider(id: string): unknown;
    reconcileForOwner(spaceId: string, userId: string): Promise<void>;
  };
  /** Holds the bot's webhook key, made when a routine first needs one. */
  secretStore?: Pick<SecretStore, "put" | "delete" | "isRemote">;
  analytics?: ProductAnalytics;
}

const ONE_SHOT_FIELDS = ["runAt", "delayMinutes", "delaySeconds"] as const;

/** Whether a schedule names any timing, apart from a lone startAt. */
function hasScheduleTiming(schedule: Record<string, unknown>): boolean {
  return [...SCHEDULE_TIMING_FIELDS, "watch"].some((field) =>
    isScheduleValueProvided(schedule[field]),
  );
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

type ScheduleCreateInput = {
  spaceId: string;
  botId: string;
  userId: string;
  threadId: string;
  /** Made in a member's private chat: it runs there and stays theirs. */
  memberUserId?: string | null;
  target?: { botId: string; threadId: string };
  name: string;
  prompt: string;
  sendToMessagingApp?: boolean;
  inChat?: boolean;
  timezone?: string;
  schedule: Record<string, unknown>;
  /** The tool's `on`: events that start the routine besides its timing, or instead of it. */
  on?: unknown;
  endAt?: string;
  endTimezone?: string;
  /** Made in a person's own turn with their first bot in its first days (see firstBotEarlyTurn). */
  firstBotEarly?: boolean;
};

/** Run the same checks before approval and again against the actual target at creation. */
async function validateScheduleCreate(
  deps: Pick<ScheduleToolDeps, "prisma" | "inboundEmailDomain">,
  input: ScheduleCreateInput,
): Promise<{ name: string; prompt: string; events: RoutineEvents } | { error: string }> {
  const name = input.name.trim();
  const prompt = input.prompt.trim();
  if (!name) return { error: "name is required." };
  if (!prompt) return { error: "prompt is required." };

  const conflict = await activeRoutineConflict(deps.prisma, {
    spaceId: input.spaceId,
    botId: input.botId,
    threadId: input.threadId,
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
    botId: input.botId,
    userId: input.userId,
    on: input.on,
    oneShot: ONE_SHOT_FIELDS.some((field) => isScheduleValueProvided(input.schedule[field])),
  });
  if ("error" in resolvedEvents) return { error: resolvedEvents.error };
  return { name, prompt, events: resolvedEvents.events };
}

/** Persist and enqueue a bot routine that wakes in the originating thread. */
export async function createScheduleFromTool(deps: ScheduleToolDeps, input: ScheduleCreateInput) {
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
  const validated = await validateScheduleCreate(deps, {
    ...input,
    botId: routineBotId,
    threadId: routineThreadId,
  });
  if ("error" in validated) return { error: validated.error };
  const { name, prompt, events } = validated;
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
        sendToMessagingApp: input.sendToMessagingApp,
        inChat: input.inChat ?? false,
        active: true,
        ...routineSubscriptionWriteData(events),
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
  captureRoutineCreated(
    deps.analytics,
    input.userId,
    row,
    input.firstBotEarly ? "first_bot" : "bot",
  );
  if (events.appSubscriptions?.length && deps.appTriggers) {
    await bestEffort(
      "reconcile app triggers after schedule_create",
      deps.appTriggers.reconcileForOwner(input.spaceId, input.userId),
    );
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
    nextRunAt: row.nextRunAt ? offsetDateTime(row.nextRunAt, row.timezone) : null,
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
    sendToMessagingApp:
      typeof args.sendToMessagingApp === "boolean" ? args.sendToMessagingApp : undefined,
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
  const validated = await validateScheduleCreate(deps, input);
  if ("error" in validated) return validated.error;
  const { events } = validated;
  const timezone = async () => input.timezone ?? (await userTimeZone(prisma, input.userId));
  const endError = async (timing: { crons: string[]; watch: unknown; nextRunAt: Date | null }) => {
    if (input.endAt === undefined) return undefined;
    const zone = await timezone();
    const end = toolRoutineEnd(input.endAt, zone, {
      ...timing,
      events: hasRoutineEvents(events),
    });
    return "error" in end ? end.error : undefined;
  };
  if (input.schedule.watch !== undefined) {
    const parsed = scheduleWatch(input.schedule);
    if (!parsed.success) return parsed.error;
    return endError({ crons: [], watch: parsed.data, nextRunAt: firstWatchCheck() });
  }
  if (hasRoutineEvents(events) && !hasScheduleTiming(input.schedule)) {
    return isScheduleValueProvided(input.schedule.startAt)
      ? "startAt is only for repeating schedules."
      : endError({ crons: [], watch: null, nextRunAt: null });
  }
  const resolved = resolveScheduleTiming(input.schedule, await timezone());
  if (!resolved.ok) return resolved.error;
  return endError({ crons: [resolved.cron], watch: null, nextRunAt: resolved.nextRunAt });
}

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
    sendToMessagingApp?: boolean;
    events: RoutineEvents;
    endAt?: string;
    firstBotEarly?: boolean;
  },
) {
  const parsed = scheduleWatch(input.schedule);
  if (!parsed.success) return { error: parsed.error };
  let binding: Awaited<ReturnType<typeof validateRoutineWatch>>;
  try {
    const bot = await deps.prisma.bot.findFirst({
      where: { id: input.botId, spaceId: input.spaceId, archivedAt: null },
      include: { computer: true },
    });
    if (!bot) return { error: "Bot not found." };
    if (parsed.data.kind === "mcp") await validateMcpRoutineEvent(deps, input, parsed.data);
    else binding = await validateRoutineWatch(deps, parsed.data, input, bot.computer);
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
        sendToMessagingApp: input.sendToMessagingApp,
        active: true,
        watch: { ...parsed.data, ...binding } as Prisma.InputJsonValue,
        ...routineSubscriptionWriteData(input.events),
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
  captureRoutineCreated(
    deps.analytics,
    input.userId,
    row,
    input.firstBotEarly ? "first_bot" : "bot",
  );
  if (input.events.appSubscriptions?.length && deps.appTriggers) {
    await bestEffort(
      "reconcile app triggers after watch schedule_create",
      deps.appTriggers.reconcileForOwner(input.spaceId, input.userId),
    );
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
    routineId?: string;
    visible?: Prisma.RoutineWhereInput;
  },
) {
  const rows = await deps.prisma.routine.findMany({
    where: {
      spaceId: input.spaceId,
      botId: input.botId,
      ...(input.routineId ? { id: input.routineId } : {}),
      ...(input.visible ? { AND: [input.visible] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const lastRunErrors = await failurePausedRunErrors(deps.prisma, rows);
  return {
    ...(input.groupThreadId ? { note: GROUP_LIST_NOTE } : {}),
    routines: rows.map((row) => ({
      routineId: row.id,
      name: row.name,
      prompt: row.prompt,
      crons: row.crons,
      sendToMessagingApp: row.sendToMessagingApp,
      inChat: row.inChat,
      active: row.active,
      ...(lastRunErrors.has(row.id) ? { lastRunError: lastRunErrors.get(row.id) } : {}),
      nextRunAt: row.nextRunAt ? offsetDateTime(row.nextRunAt, row.timezone) : null,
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
