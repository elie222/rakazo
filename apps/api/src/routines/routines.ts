import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { routineWakeupJob } from "@rakazo/adapter-kit";
import type { OwnerComputerRefusal } from "@rakazo/adapters";
import {
  advisoryLock,
  botsWithEventRoutines,
  firstWatchCheck,
  inboundRoutineModelRefusal,
  listAgentSkillRecords,
  ownerComputerRefusal,
  parsePlaybook,
  parseRoutineWatch,
  parseRoutineWatchState,
  routineComputerFingerprint,
  routineGroupThreadId,
  routineRunModelPin,
  routineTestRunNonce,
} from "@rakazo/adapters";
import type { Actor, CreateRoutineInput, Routine } from "@rakazo/contracts";
import {
  canonicalPiProviderId,
  hasSpaceEventSubscriptions,
  legacyRoutineFromSubscriptions,
  mergeSubscriptionsWithLegacy,
  RoutineEmailSendersSchema,
  RoutineEventFiltersSchema,
  RoutineSubscriptionsSchema,
  subscriptionsFromLegacyRoutine,
} from "@rakazo/contracts";
import type { SkillRecord } from "@rakazo/core";
import {
  ClientError,
  displayName,
  formatSkillRunPrompt,
  hasMixedOneShotSchedule,
  isOneShotRoutineCrons,
  nextCronDateAcrossStrict,
  promptInvokesSkill,
  routineScheduleDelayed,
  routineSkillSnapshot,
  WORKING_RUN_STATUSES,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  assertBotChatOpen,
  IsolationError,
  isPrivateBot,
  readJsonColumn,
  routineActorVisibleWhere,
} from "@rakazo/db";
import type { RouterDeps } from "../router.js";
import type { RouterContext } from "../routes/context.js";

export async function assertRoutineTriggers(
  prisma: RouterDeps["prisma"],
  owner: Pick<Actor, "spaceId" | "userId">,
  modelProvider: string | null | undefined,
  triggers: {
    subscriptions?: CreateRoutineInput["subscriptions"];
    messageProvider?: string | null;
    webhookEnabled?: boolean;
    githubEnabled?: boolean;
    emailSenders?: string | null;
  },
) {
  if (
    !triggers.messageProvider &&
    !triggers.webhookEnabled &&
    !triggers.githubEnabled &&
    !triggers.emailSenders &&
    !hasSpaceEventSubscriptions(triggers.subscriptions)
  )
    return;
  const refusal = await inboundRoutineModelRefusal(prisma, owner, modelProvider);
  if (refusal) throw new ClientError("BAD_REQUEST", refusal);
}

export function assertRoutineSchedule(input: CreateRoutineInput): void {
  if (hasMixedOneShotSchedule(input.crons)) {
    throw new ORPCError("BAD_REQUEST", {
      message: "A one-time schedule can't be combined with other schedules.",
    });
  }
  if (input.active && isOneShotRoutineCrons(input.crons)) {
    throw new ORPCError("BAD_REQUEST", {
      message: "One-shot schedules must be created from chat.",
    });
  }
}

export function routineNextRunAt(input: CreateRoutineInput): Date | null {
  // Validate every recurring cron even when inactive; @once and webhook-only have no next date.
  let nextRunAt: Date | null = null;
  if (input.crons.length > 0 && !isOneShotRoutineCrons(input.crons)) {
    const computedNextRunAt = nextRoutineDate(input.crons, input.timezone);
    nextRunAt = input.active ? computedNextRunAt : null;
  }
  // A change trigger takes its first reading right away; that reading is the baseline.
  if (input.watch && input.active) nextRunAt = firstWatchCheck();
  return nextRunAt;
}

export function resolveCreateRoutineEvents(input: CreateRoutineInput) {
  if (input.subscriptions !== undefined) {
    const legacy = legacyRoutineFromSubscriptions(input.subscriptions, input.eventFilters.watch);
    return {
      subscriptions: input.subscriptions,
      ...legacy,
    };
  }
  return {
    subscriptions: subscriptionsFromLegacyRoutine(input),
    webhookEnabled: input.webhookEnabled,
    githubEnabled: input.githubEnabled,
    messageProvider: input.messageProvider,
    emailSenders: input.emailSenders,
    eventFilters: input.eventFilters,
  };
}

export function routineRowData(
  actor: Actor,
  input: CreateRoutineInput,
  nextRunAt: Date | null,
  privateBot = false,
) {
  const events = resolveCreateRoutineEvents(input);
  return {
    spaceId: actor.spaceId,
    botId: input.botId,
    userId: actor.userId,
    ...(privateBot ? { memberUserId: actor.userId } : {}),
    name: input.name,
    prompt: input.prompt,
    crons: input.crons,
    timezone: input.timezone,
    notify: input.notify,
    // What a watch read is not the owner's words, so it never runs as a turn in the chat.
    inChat: input.inChat && !input.watch,
    sendToMessagingApp: input.sendToMessagingApp,
    rememberItems: input.rememberItems,
    active: input.active,
    // compat-shim(after v0.41.0): dual-write canonical subscriptions alongside legacy columns.
    subscriptions: events.subscriptions as Prisma.InputJsonValue,
    webhookEnabled: events.webhookEnabled,
    githubEnabled: events.githubEnabled,
    messageProvider: events.messageProvider,
    emailSenders: events.emailSenders,
    eventFilters: events.eventFilters as Prisma.InputJsonValue,
    modelProvider: input.modelProvider,
    modelId: input.modelId,
    thinkingLevel: input.thinkingLevel,
    ...(input.watch ? { watch: input.watch as Prisma.InputJsonValue } : {}),
    nextRunAt,
    endsAt: input.endsAt ? new Date(input.endsAt) : null,
  };
}

export function nextRoutineDate(crons: string[], timezone: string): Date {
  let next: Date | null;
  try {
    next = nextCronDateAcrossStrict(crons, new Date(), timezone);
  } catch {
    // Parsing the caller's expressions is all this does, so any failure is a malformed one.
    throw new ClientError("BAD_REQUEST", "Enter a valid cron expression.");
  }
  if (!next) throw new ORPCError("BAD_REQUEST", { message: "Enter a valid cron expression." });
  return next;
}

export function mapRoutine(row: {
  id: string;
  botId: string;
  name: string;
  prompt: string;
  crons: string[];
  timezone: string;
  active: boolean;
  notify: boolean;
  inChat: boolean;
  sendToMessagingApp?: boolean;
  rememberItems?: boolean;
  webhookEnabled: boolean;
  githubEnabled: boolean;
  messageProvider: string | null;
  emailSenders: string | null;
  eventFilters: unknown;
  subscriptions?: unknown;
  modelProvider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  watch: unknown;
  watchState: unknown;
  lastRunAt: Date | null;
  nextRunAt: Date | null;
  endsAt: Date | null;
  createdAt: Date;
}): Routine {
  const emailSenders = RoutineEmailSendersSchema.safeParse(row.emailSenders).data ?? null;
  const eventFilters = readJsonColumn(
    RoutineEventFiltersSchema,
    row.eventFilters,
    { table: "routines", column: "eventFilters", id: row.id },
    { fallback: {} },
  );
  const storedSubscriptions =
    row.subscriptions !== undefined
      ? (RoutineSubscriptionsSchema.safeParse(row.subscriptions).data ?? [])
      : [];
  // compat-shim(after v0.41.0): derive legacy kinds from legacy columns during mixed deploys while
  // preserving canonical `kind: "event"` subscriptions from `row.subscriptions`.
  const subscriptions = mergeSubscriptionsWithLegacy(storedSubscriptions, {
    webhookEnabled: row.webhookEnabled,
    githubEnabled: row.githubEnabled,
    messageProvider: row.messageProvider,
    emailSenders,
    eventFilters,
  });
  return {
    id: row.id,
    botId: row.botId,
    name: row.name,
    prompt: row.prompt,
    crons: row.crons,
    timezone: row.timezone,
    active: row.active,
    notify: row.notify,
    inChat: row.inChat,
    sendToMessagingApp: row.sendToMessagingApp ?? false,
    rememberItems: row.rememberItems ?? false,
    webhookEnabled: row.webhookEnabled,
    githubEnabled: row.githubEnabled,
    messageProvider: row.messageProvider,
    emailSenders,
    eventFilters,
    subscriptions,
    modelProvider: row.modelProvider ? canonicalPiProviderId(row.modelProvider) : null,
    modelId: row.modelId ?? null,
    thinkingLevel: (row.thinkingLevel as Routine["thinkingLevel"]) ?? null,
    watch: parseRoutineWatch(row.watch),
    watchState: parseRoutineWatchState(row.watchState),
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    scheduleDelayed: routineScheduleDelayed({
      active: row.active,
      nextRunAt: row.nextRunAt?.getTime() ?? null,
    }),
    createdAt: row.createdAt.toISOString(),
  };
}

type RoutineRow = Parameters<typeof mapRoutine>[0] & {
  userId: string;
  threadId: string | null;
  computerPromptHash: string | null;
};

type RoutineViewDeps = Pick<RouterDeps, "prisma" | "userDevices">;

/** Refusals the owner can't undo in the routine's editor, so the switch is left out. */
const SWITCH_HIDDEN: ReadonlySet<OwnerComputerRefusal> = new Set([
  "other_owner",
  "group",
  "event_routines",
]);

/**
 * "Use my computer" for each routine the viewer may switch it on for, while they have a computer
 * paired (see ownerComputerRefusal). It shows on only while a run would still get the computer.
 */
async function computerSwitches(
  deps: RoutineViewDeps,
  actor: Actor,
  rows: RoutineRow[],
  knownBotOwners: ReadonlyMap<string, string>,
): Promise<Map<string, boolean>> {
  const own = rows.filter((row) => row.userId === actor.userId);
  if (own.length === 0 || !deps.userDevices) return new Map();
  const botIds = [...new Set(own.map((row) => row.botId))];
  const missingBotIds = botIds.filter((id) => !knownBotOwners.has(id));
  const threadIds = [...new Set(own.flatMap((row) => (row.threadId ? [row.threadId] : [])))];
  const [bots, eventBots, groupThreads, pairedSince] = await Promise.all([
    missingBotIds.length > 0
      ? deps.prisma.bot.findMany({
          where: { id: { in: missingBotIds } },
          select: { id: true, userId: true },
        })
      : Promise.resolve([]),
    botsWithEventRoutines(deps.prisma, botIds),
    deps.prisma.thread.findMany({
      where: { id: { in: threadIds }, groupId: { not: null } },
      select: { id: true },
    }),
    deps.userDevices.pairedSince(actor.userId),
  ]);
  if (!pairedSince) return new Map();
  const botOwners = new Map(knownBotOwners);
  for (const bot of bots) botOwners.set(bot.id, bot.userId);
  const groups = new Set(groupThreads.map((thread) => thread.id));
  const skills = own.some((row) => row.computerPromptHash)
    ? await listAgentSkillRecords(deps.prisma, actor)
    : [];
  const switches = new Map<string, boolean>();
  for (const row of own) {
    const refused = ownerComputerRefusal({
      ownerId: actor.userId,
      userId: row.userId,
      botUserId: botOwners.get(row.botId) ?? "",
      inChat: row.inChat,
      watch: row.watch,
      groupThread: row.threadId !== null && groups.has(row.threadId),
      botEventRoutines: eventBots.has(row.botId),
      approved: row.computerPromptHash,
      current: routineComputerFingerprint(row.prompt, skills),
    });
    if (refused && SWITCH_HIDDEN.has(refused)) continue;
    switches.set(row.id, Boolean(row.computerPromptHash) && refused === null);
  }
  return switches;
}

/**
 * The routines as a member of the Space sees them, each with whose accounts it runs with: the
 * owner's display name and whether that is the viewer, never their id or email.
 */
export async function routineViews(
  deps: RoutineViewDeps,
  actor: Actor,
  rows: RoutineRow[],
  knownBotOwners?: ReadonlyMap<string, string>,
): Promise<Routine[]> {
  if (rows.length === 0) return [];
  const { prisma } = deps;
  const botOwners = new Map<string, string>();
  if (knownBotOwners) {
    for (const [botId, userId] of knownBotOwners) {
      if (typeof userId === "string" && userId) botOwners.set(botId, userId);
    }
  }
  const missingBotIds = [
    ...new Set(rows.map((row) => row.botId).filter((id) => !botOwners.has(id))),
  ];
  if (missingBotIds.length > 0 && typeof prisma.bot?.findMany === "function") {
    const bots = await prisma.bot.findMany({
      where: { id: { in: missingBotIds } },
      select: { id: true, userId: true },
    });
    for (const bot of bots) {
      if (typeof bot.userId === "string" && bot.userId) botOwners.set(bot.id, bot.userId);
    }
  }
  const computer = await computerSwitches(deps, actor, rows, botOwners);
  const owners = await prisma.spaceMember.findMany({
    where: { spaceId: actor.spaceId, userId: { in: [...new Set(rows.map((row) => row.userId))] } },
    select: {
      userId: true,
      member: { select: { user: { select: { name: true, email: true } } } },
    },
  });
  // A name that holds its account's email address would show that address to the whole Space.
  const names = new Map(
    owners.map(({ userId, member: { user } }) => [
      userId,
      user.name.toLowerCase().includes(user.email.toLowerCase()) ? "" : user.name,
    ]),
  );
  return rows.map((row) => {
    const name = names.get(row.userId);
    const botOwner = botOwners.get(row.botId);
    return {
      ...mapRoutine(row),
      editable: row.userId === actor.userId,
      ...(botOwner !== undefined ? { canUseInboundTriggers: botOwner === actor.userId } : {}),
      runsAs:
        name === undefined
          ? null
          : { name: displayName(name, "Member"), isViewer: row.userId === actor.userId },
      ...(computer.has(row.id) ? { useComputer: computer.get(row.id) } : {}),
    };
  });
}

/** One routine as `routineViews` shows it, for the one a member just created or changed. */
export async function routineView(
  deps: RoutineViewDeps,
  actor: Actor,
  row: RoutineRow,
  knownBotOwners?: ReadonlyMap<string, string>,
): Promise<Routine> {
  const [view] = await routineViews(deps, actor, [row], knownBotOwners);
  if (!view) throw new IsolationError();
  return view;
}

/** Only a routine's owner changes it; other members may turn it on or off (see routines.update). */
export async function listRoutinesDto(
  deps: RouterDeps,
  actor: Actor,
  botId: string,
  knownBotOwners?: ReadonlyMap<string, string>,
) {
  const rows = await deps.prisma.routine.findMany({
    where: { botId, spaceId: actor.spaceId, AND: [routineActorVisibleWhere(actor.userId)] },
  });
  return routineViews(deps, actor, rows, knownBotOwners);
}

export function createRoutineAnnouncer(deps: RouterDeps) {
  const announceRoutine = async (
    actor: Actor,
    bot: { id: string; thread: { id: string } | null },
    row: Awaited<ReturnType<typeof deps.prisma.routine.create>>,
  ) => {
    if (bot.thread) {
      await deps.events.append({
        spaceId: actor.spaceId,
        threadId: bot.thread.id,
        botId: bot.id,
        type: "routine.created",
        payload: { name: row.name },
      });
    }
    if (row.active && row.nextRunAt) {
      await deps.jobs.enqueue(routineWakeupJob(row.id, row.nextRunAt));
    }
  };
  return announceRoutine;
}

/** A routine in the caller's Space on a bot they may use, the check behind every routine test run. */
export async function routineTestTarget(
  prisma: PrismaClient,
  repos: RouterContext["repos"],
  actor: Actor,
  routineId: string,
) {
  const routine = await prisma.routine.findFirst({
    where: { id: routineId, spaceId: actor.spaceId, AND: [routineActorVisibleWhere(actor.userId)] },
  });
  if (!routine) throw new IsolationError();
  const bot = await repos.getBot(actor, routine.botId);
  // A private routine runs only in its member's own chat with a private bot.
  if (routine.memberUserId && !isPrivateBot(bot)) throw new IsolationError();
  if (!bot.thread) throw new IsolationError();
  return { routine, botId: bot.id, threadId: bot.thread.id, privateBot: isPrivateBot(bot) };
}

/**
 * Run now: the same chat a scheduled tick would use, so a routine made in a group chat runs there.
 * Spaces share their groups, so a member who may run the routine may see its group.
 */
export async function routineRunNowTarget(
  prisma: PrismaClient,
  repos: RouterContext["repos"],
  actor: Actor,
  routineId: string,
) {
  const target = await routineTestTarget(prisma, repos, actor, routineId);
  const groupThreadId = await routineGroupThreadId(
    prisma,
    target.routine,
    target.botId,
    target.privateBot,
  );
  return groupThreadId ? { ...target, threadId: groupThreadId } : target;
}

export { routineTestRunNonce };

/** A test run and the group chat it went to, null when it ran in the bot's own chat. */
const testRunSelect = { id: true, thread: { select: { groupId: true } } } as const;

/**
 * The run a nonce already created. The database keeps a nonce unique across the Space, so the
 * lookup is never narrowed to a thread: a retry must find the original run even after its group
 * was archived and the target moved to the bot's chat.
 */
export async function findRoutineTestRun(
  db: Pick<PrismaClient, "run">,
  actor: Actor,
  routineId: string,
  nonce: string | undefined,
) {
  if (!nonce) return null;
  return db.run.findFirst({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      routineId,
      clientNonce: nonce,
    },
    select: testRunSelect,
  });
}

/**
 * The run this person's earlier Run now is still working on, so pressing again returns it. Edited
 * instructions or another model set on the routine itself make it a new run. The lock makes
 * presses at once wait their turn.
 */
export async function findWorkingTestRun(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: Awaited<ReturnType<typeof routineTestTarget>>,
  prompt: string,
) {
  const { routine, threadId } = target;
  await advisoryLock(tx, "routine-run-now", `${routine.id}:${actor.userId}`);
  const { modelProvider, modelId, ...pin } = routineRunModelPin(routine);
  const runs = await tx.run.findMany({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      routineId: routine.id,
      threadId,
      status: { in: [...WORKING_RUN_STATUSES] },
      modelPinned: false,
      ...pin,
      // A backup model that takes over replaces the run's model, but the routine stays unedited.
      ...(pin.modelPinned && {
        OR: [{ modelProvider, modelId }, { createdAt: { gte: routine.updatedAt } }],
      }),
      // Only a run started by hand saves this; a scheduled one never stands in for a press.
      task: { routinePromptSnapshot: true },
    },
    orderBy: { createdAt: "desc" },
    select: { ...testRunSelect, task: { select: { prompt: true } } },
  });
  // Prompts are encrypted at rest, so they can only be compared once read.
  return runs.find((run) => run.task.prompt === prompt);
}

/** Resolve both kinds of skills before computing a Page revision or queuing a manual run. */
export async function manualRoutineInstructions(
  prisma: PrismaClient,
  actor: Actor,
  target: Awaited<ReturnType<typeof routineTestTarget>>,
  skills: readonly SkillRecord[],
) {
  const { routine, botId, threadId } = target;
  const snapshot = routineSkillSnapshot(routine.prompt, skills);
  if (routine.computerPromptHash) return snapshot;
  const taught = await prisma.taughtSkill.findMany({
    where: {
      spaceId: actor.spaceId,
      botId,
      userId: actor.userId,
      status: "saved",
      OR: [
        { memberUserId: null },
        {
          memberUserId: actor.userId,
          space: { threads: { some: { id: threadId, memberUserId: actor.userId } } },
        },
      ],
    },
    select: { name: true, goal: true, playbook: true },
    orderBy: { id: "asc" },
  });
  const match = taught.find((skill) =>
    promptInvokesSkill(routine.prompt, skill.name || skill.goal),
  );
  if (!match) return snapshot;
  const instructions = formatSkillRunPrompt(
    match.name || match.goal.slice(0, 80),
    parsePlaybook(match.playbook),
  );
  return { ...snapshot, prompt: `${instructions}\n\n${snapshot.prompt}` };
}

/** Task + run commit together; a run already saved under the nonce fails the insert. */
export async function createRoutineTestRun(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: Awaited<ReturnType<typeof routineTestTarget>>,
  instructions: ReturnType<typeof routineSkillSnapshot>,
  nonce: string | undefined,
) {
  const { routine, botId, threadId } = target;
  const task = await tx.task.create({
    data: {
      spaceId: actor.spaceId,
      botId,
      threadId,
      userId: actor.userId,
      ...instructions,
      routinePromptSnapshot: true,
      status: "queued",
    },
  });
  // The bot may have switched chats since the target was read.
  await assertBotChatOpen(tx, threadId);
  const currentModel = await tx.routine.findUnique({
    where: { id: routine.id },
    select: { modelProvider: true, modelId: true, thinkingLevel: true },
  });
  if (!currentModel) throw new IsolationError();
  return tx.run.create({
    data: {
      spaceId: actor.spaceId,
      botId,
      threadId,
      taskId: task.id,
      userId: actor.userId,
      status: "queued",
      trigger: "routine",
      routineId: routine.id,
      ...routineRunModelPin(currentModel),
      // Record who pressed Run now even for clients without an idempotency key.
      clientNonce: nonce ?? routineTestRunNonce(actor, randomUUID()),
    },
    select: { ...testRunSelect, status: true },
  });
}
