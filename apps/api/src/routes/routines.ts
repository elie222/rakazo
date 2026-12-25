import { ORPCError } from "@orpc/server";
import { routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import {
  captureRoutineCreated,
  eventFiltersAfterUpdate,
  firstWatchCheck,
  hasRoutineEvents,
  isMcpEventRetryable,
  lockOwnerComputerApproval,
  McpEventRequestError,
  ownerComputerRefusal,
  parseRoutineWatch,
  postRoutineNotice,
  RoutineWatchError,
  routineComputerFingerprint,
  routineEditChange,
  routineEdited,
  routineEndError,
  routineEnded,
  routineEndInZone,
  routineNoticeTarget,
  runBeforeEnd,
  saveInboundTrigger,
  stableStringify,
  stopThreadRuns,
  TRANSFERRED_WATCH_ERROR,
  transferredToolWatch,
  validateMcpRoutineEvent,
  validateRoutineWatch,
  wakeRun,
  watchBinding,
} from "@rakazo/adapters";
import type {
  Actor,
  PageRoutineAction,
  RoutineSubscription,
  RoutineWatch,
} from "@rakazo/contracts";
import {
  botAllowsUserComputer,
  canonicalPiProviderId,
  hasNonLegacySubscriptions,
  isNonLegacySubscription,
  legacyRoutineFromSubscriptions,
  mergeSubscriptionsWithLegacy,
  ROUTINE_TRIGGER_REQUIRED,
  RoutineEmailSendersSchema,
  RoutineEventFiltersSchema,
  RoutineSubscriptionsSchema,
  routineEventFiltersIssue,
  routineWatchNarrowable,
} from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  ClientError,
  hasMixedOneShotSchedule,
  isOneShotRoutineCrons,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  assertCanChangeBot,
  IsolationError,
  isPrivateBot,
  isRecordNotFound,
  lockValidatedCliConnection,
  memberVisibleWhere,
  Prisma,
  routineActorVisibleWhere,
  safeIsSpaceOwner,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  visibleBotWhere,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { assertRoutineModel } from "../bots/model-pins.js";
import {
  lockPageRoutineAction,
  pageRoutineRevision,
  pageRoutineTarget,
} from "../content/page-routine-action.js";
import { assertEmailTrigger } from "../email/bot-email-address.js";
import { listRoutineRuns } from "../routines/routine-runs.js";
import {
  assertRoutineSchedule,
  assertRoutineTriggers,
  createRoutineTestRun,
  findRoutineTestRun,
  findWorkingTestRun,
  listRoutinesDto,
  manualRoutineInstructions,
  nextRoutineDate,
  resolveCreateRoutineEvents,
  routineNextRunAt,
  routineRowData,
  routineRunNowTarget,
  routineTestRunNonce,
  routineView,
  routineViews,
} from "../routines/routines.js";
import type { RouterContext } from "./context.js";

/** A watch the caller wrote that cannot be checked is theirs to fix; anything else is a fault. */
async function assertRoutineWatch(
  deps: RouterContext["deps"],
  watch: RoutineWatch,
  actor: Actor,
  bot: { id: string; computer?: { scope: string } | null },
) {
  return validateRoutineWatch(
    { connector: deps.connectors, prisma: deps.prisma },
    watch,
    { ...actor, botId: bot.id },
    bot.computer,
  ).catch((error: unknown) => {
    if (error instanceof RoutineWatchError) throw new ClientError("BAD_REQUEST", error.message);
    throw error;
  });
}

async function readMcpEvents<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (isMcpEventRetryable(error))
      throw new ClientError("SERVICE_UNAVAILABLE", "Could not read MCP events. Try again.");
    if (error instanceof McpEventRequestError) throw new ClientError("BAD_REQUEST", error.message);
    throw error;
  }
}

async function assertAppTriggerSubscriptions(
  deps: RouterContext["deps"],
  actor: Actor,
  subscriptions: readonly RoutineSubscription[] | undefined,
): Promise<void> {
  const appSubs = subscriptions?.filter((sub) => sub.kind === "app") ?? [];
  if (appSubs.length === 0) return;
  for (const sub of appSubs) {
    if (deps.appTriggers && !deps.appTriggers.getProvider(sub.provider)) {
      throw new ClientError("BAD_REQUEST", "This app trigger provider is not configured.");
    }
  }
  const accountIds = [...new Set(appSubs.map((sub) => sub.accountId))];
  const accounts = await deps.prisma.externalTriggerAccount.findMany({
    where: { spaceId: actor.spaceId, userId: actor.userId, id: { in: accountIds } },
    select: { id: true, provider: true, app: true },
  });
  const byId = new Map(accounts.map((a) => [a.id, a]));
  for (const sub of appSubs) {
    const account = byId.get(sub.accountId);
    if (!account || account.provider !== sub.provider || account.app !== sub.app) {
      throw new ClientError("BAD_REQUEST", "Connected trigger account not found for this app.");
    }
  }
}

export function routinesRoutes(ctx: RouterContext) {
  const { deps, repos, announceRoutine, codexCatalog, agentSkills, authed } = ctx;

  async function validateWatch(
    watch: RoutineWatch,
    actor: Actor,
    bot: { id: string; computer?: { scope: string } | null },
  ) {
    if (watch.kind !== "mcp") return assertRoutineWatch(deps, watch, actor, bot);
    await readMcpEvents(() => validateMcpRoutineEvent(deps, { ...actor, botId: bot.id }, watch));
  }

  /**
   * "Use my computer" on: the fingerprint of the prompt the owner's editor showed, which this same
   * update stores, while they have a computer paired and the routine may use it (see
   * ownerComputerRefusal).
   */
  async function approveComputerPrompt(routine: {
    id: string;
    spaceId: string;
    userId: string;
    botId: string;
    botUserId: string;
    botDisabledBuiltinTools: readonly string[] | undefined;
    threadId: string | null;
    prompt: string | undefined;
  }): Promise<string> {
    const { prompt } = routine;
    if (prompt === undefined || !(await deps.userDevices?.pairedSince(routine.userId))) {
      throw new ClientError("BAD_REQUEST", "This routine can't use your computer.");
    }
    const thread = routine.threadId
      ? await deps.prisma.thread.findUnique({
          where: { id: routine.threadId },
          select: { groupId: true },
        })
      : null;
    const fingerprint = routineComputerFingerprint(prompt);
    const refused = ownerComputerRefusal({
      ownerId: routine.userId,
      userId: routine.userId,
      botUserId: routine.botUserId,
      groupThread: Boolean(thread?.groupId),
      botAllowsComputer: botAllowsUserComputer(routine.botDisabledBuiltinTools),
      current: fingerprint,
    });
    if (refused === "bot_disabled") {
      throw new ClientError(
        "BAD_REQUEST",
        "This bot doesn't have permission to use your computer.",
      );
    }
    if (refused) {
      throw new ClientError("BAD_REQUEST", "This routine can't use your computer.");
    }
    return fingerprint;
  }

  async function runNow(
    actor: Actor,
    routineId: string,
    clientNonce: string | undefined,
    pageAction?: PageRoutineAction & { revision: string },
  ) {
    const nonce = clientNonce ? routineTestRunNonce(actor, clientNonce) : undefined;
    // Access is checked first, so a retry can't return a run for a bot the caller lost.
    // A Page that was published again since the first try must not hide the run it started.
    const target = pageAction
      ? await pageRoutineTarget(
          deps.prisma,
          repos,
          actor,
          { ...pageAction, routineId },
          { replay: true },
        )
      : await routineRunNowTarget(deps.prisma, repos, actor, routineId);
    const findExisting = (db: Pick<PrismaClient, "run"> = deps.prisma) =>
      findRoutineTestRun(db, actor, target.routine.id, nonce);
    // The group chat a run went to, so the client can follow it there.
    const runResult = (run: { id: string; thread: { groupId: string | null } }) => ({
      runId: run.id,
      groupId: run.thread.groupId,
    });
    const existing = await findExisting();
    if (existing) return runResult(existing);
    const skillRecords = await agentSkills.listWithContent(actor);
    const instructions = await manualRoutineInstructions(deps.prisma, actor, target, skillRecords);
    const { prompt } = instructions;
    let run: { id: string; thread: { groupId: string | null } };
    try {
      // Task + run must commit together so a nonce collision cannot leave an orphan queued Task.
      run = await withTransactionRetry(() =>
        deps.prisma.$transaction(
          async (tx) => {
            const existing = await findExisting(tx);
            if (existing) return existing;
            if (pageAction) {
              // The prompt queued for this run must be the one the viewer confirmed, skills included.
              if (
                pageRoutineRevision(target.routine, target.threadId, prompt) !== pageAction.revision
              )
                throw new ClientError(
                  "CONFLICT",
                  "The routine changed. Review it again before running.",
                );
              await lockPageRoutineAction(
                tx,
                actor,
                { ...pageAction, routineId: target.routine.id },
                { ...target, prompt },
              );
            } else if (!nonce) {
              // A request id must find its own run again later, so it never borrows another one.
              const working = await findWorkingTestRun(tx, actor, target, prompt);
              if (working) return working;
            }
            return createRoutineTestRun(tx, actor, target, instructions, nonce);
          },
          pageAction ? THREAD_LOCK_TRANSACTION_OPTIONS : undefined,
        ),
      );
    } catch (error) {
      const existing = await findExisting();
      if (existing) return runResult(existing);
      throw error;
    }
    await wakeRun(deps.jobs, run.id, { keepExisting: true });
    return runResult(run);
  }

  return {
    routines: {
      mcpEventServers: authed.routines.mcpEventServers.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        return deps.mcpEvents?.servers({ ...context.actor, botId: input.botId }) ?? [];
      }),
      mcpEventTypes: authed.routines.mcpEventTypes.handler(async ({ context, input }) => {
        await repos.getBot(context.actor, input.botId);
        const { mcpEvents } = deps;
        if (!mcpEvents) return [];
        return readMcpEvents(() =>
          mcpEvents.types({ ...context.actor, botId: input.botId }, input.serverId),
        );
      }),
      listForMentions: authed.routines.listForMentions.handler(async ({ context, input }) => {
        const { actor } = context;
        const spaceOwner = await safeIsSpaceOwner(deps.prisma, actor);
        // Same visibility predicates as getBot, so a batch never widens what routines/list allows.
        const bots = await deps.prisma.bot.findMany({
          where: {
            id: { in: input.botIds },
            spaceId: actor.spaceId,
            archivedAt: null,
            AND: [visibleBotWhere(actor.userId, spaceOwner)],
          },
          select: { id: true, userId: true },
        });
        const rows = await deps.prisma.routine.findMany({
          where: {
            botId: { in: bots.map((bot) => bot.id) },
            spaceId: actor.spaceId,
            AND: [routineActorVisibleWhere(actor.userId)],
          },
        });
        const botOwners = new Map(bots.map((bot) => [bot.id, bot.userId]));
        const views = await routineViews(deps, actor, rows, botOwners);
        return bots.map((bot) => ({
          botId: bot.id,
          routines: views.filter((routine) => routine.botId === bot.id),
        }));
      }),
      history: authed.routines.history.handler(async ({ context, input }) =>
        listRoutineRuns(deps.prisma, context.actor, input.routineId, input.before, input.limit),
      ),
      list: authed.routines.list.handler(async ({ context, input }) => {
        const { actor } = context;
        const bot = await repos.getBot(actor, input.botId);
        const routines = await listRoutinesDto(
          deps,
          actor,
          input.botId,
          new Map([[bot.id, bot.userId]]),
        );
        if (!input.includeActiveRuns || routines.length === 0) return routines;
        const running = await deps.prisma.run.findMany({
          where: {
            spaceId: actor.spaceId,
            botId: bot.id,
            routineId: { in: routines.map(({ id }) => id) },
            status: { in: [...ACTIVE_RUN_STATUSES] },
            thread: memberVisibleWhere(actor.userId),
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          distinct: ["routineId"],
          select: { id: true, routineId: true },
        });
        const byRoutine = new Map(running.map(({ routineId, id }) => [routineId, id]));
        return routines.map((routine) => ({ ...routine, activeRunId: byRoutine.get(routine.id) }));
      }),
      stopRun: authed.routines.stopRun.handler(async ({ context, input }) => {
        const { actor } = context;
        const bot = await repos.getBot(actor, input.botId);
        const run = await deps.prisma.run.findFirst({
          where: {
            id: input.runId,
            routineId: input.routineId,
            botId: input.botId,
            spaceId: actor.spaceId,
            routine: routineActorVisibleWhere(actor.userId),
            thread: memberVisibleWhere(actor.userId),
          },
          select: { threadId: true },
        });
        if (run) {
          await stopThreadRuns(
            deps,
            actor,
            { kind: "bot", botId: bot.id, threadId: run.threadId },
            input,
          );
        }
        return { ok: true as const };
      }),
      create: authed.routines.create.handler(async ({ context, input }) => {
        assertRoutineSchedule(input);
        const bot = await repos.getBot(context.actor, input.botId);
        await assertCanChangeBot(deps.prisma, context.actor, bot, { ignorePrivateMode: true });
        const events = resolveCreateRoutineEvents(input);
        // Webhook, GitHub, email, Space event, and app trigger deliveries run as the bot's creator and select only their routines.
        if (
          (events.webhookEnabled ||
            events.githubEnabled ||
            events.emailSenders ||
            hasNonLegacySubscriptions(events.subscriptions)) &&
          context.actor.userId !== bot.userId
        ) {
          throw new ClientError(
            "FORBIDDEN",
            "Only the bot's creator can add a webhook, GitHub, email, Space event, or app trigger to its routines.",
          );
        }
        const binding = input.watch && (await validateWatch(input.watch, context.actor, bot));
        if (events.emailSenders) {
          await assertEmailTrigger(deps.prisma, deps.env.inboundEmailDomain, bot.id);
        }
        await assertAppTriggerSubscriptions(deps, context.actor, events.subscriptions);
        if (input.active)
          await assertRoutineTriggers(
            deps.prisma,
            context.actor,
            input.modelProvider ?? bot.modelProvider,
            events,
          );
        const validatedCli = await assertRoutineModel(deps, context.actor, input, codexCatalog);
        const data = routineRowData(
          context.actor,
          input,
          routineNextRunAt(input),
          isPrivateBot(bot),
        );
        const endError = routineEndError(
          {
            ...data,
            watch: input.watch,
            events: hasRoutineEvents(events),
          },
          { end: true, nextRun: true },
        );
        if (endError) throw new ClientError("BAD_REQUEST", endError);
        if (binding && input.watch)
          data.watch = { ...input.watch, ...binding } as Prisma.InputJsonValue;
        const row = await saveInboundTrigger(
          deps.prisma,
          input.active && hasRoutineEvents(events)
            ? { ...context.actor, botId: bot.id, modelProvider: input.modelProvider }
            : null,
          async (tx) => {
            if (validatedCli) await lockValidatedCliConnection(tx, validatedCli);
            return tx.routine.create({ data });
          },
          Boolean(validatedCli),
        );
        if (events.subscriptions?.some((sub) => sub.kind === "app") && deps.appTriggers) {
          await bestEffort(
            "reconcile app triggers after routine create",
            deps.appTriggers.reconcileForOwner(context.actor.spaceId, context.actor.userId),
          );
        }
        captureRoutineCreated(deps.analytics, context.actor.userId, row, "page");
        await announceRoutine(context.actor, bot, row);
        await postRoutineNotice(deps, {
          ...routineNoticeTarget(row),
          change: "created",
          name: row.name,
          routine: {
            webhookEnabled: row.webhookEnabled,
            githubEnabled: row.githubEnabled,
            active: row.active,
          },
        });
        return await routineView(deps, context.actor, row, new Map([[bot.id, bot.userId]]));
      }),
      update: authed.routines.update.handler(async ({ context, input }) => {
        // Archived bots keep their routines paused, so resolve an active parent before any write.
        const existing = await deps.prisma.routine.findFirst({
          where: {
            id: input.routineId,
            spaceId: context.actor.spaceId,
            bot: { archivedAt: null },
            AND: [routineActorVisibleWhere(context.actor.userId)],
          },
        });
        if (!existing) throw new ORPCError("NOT_FOUND");
        // A routine runs with its owner's accounts, so only they change what it does. Anyone in
        // the Space may still turn it on or off, which keeps it theirs.
        if (existing.userId !== context.actor.userId) {
          const { routineId: _routineId, active: _active, ...changes } = input;
          if (Object.values(changes).some((value) => value !== undefined)) {
            throw new ClientError("FORBIDDEN", "Only the routine's owner can change it.");
          }
        }
        const bot = await repos.getBot(context.actor, existing.botId);
        await assertCanChangeBot(deps.prisma, context.actor, bot, { ignorePrivateMode: true });
        const active = input.active ?? existing.active;
        const crons = input.crons ?? existing.crons;
        const timezone = input.timezone ?? existing.timezone;
        const previousWatch = parseRoutineWatch(existing.watch);
        const watch = input.watch === undefined ? previousWatch : input.watch;
        const preservedWatchFilter =
          input.eventFilters !== undefined
            ? input.eventFilters.watch
            : input.watch === undefined || routineWatchNarrowable(watch)
              ? RoutineEventFiltersSchema.safeParse(existing.eventFilters).data?.watch
              : undefined;
        const fromSubscriptions =
          input.subscriptions !== undefined
            ? legacyRoutineFromSubscriptions(input.subscriptions, preservedWatchFilter)
            : undefined;
        const webhookEnabled =
          fromSubscriptions?.webhookEnabled ?? input.webhookEnabled ?? existing.webhookEnabled;
        const githubEnabled =
          fromSubscriptions?.githubEnabled ?? input.githubEnabled ?? existing.githubEnabled;
        const messageProvider =
          fromSubscriptions !== undefined
            ? fromSubscriptions.messageProvider
            : input.messageProvider === undefined
              ? existing.messageProvider
              : input.messageProvider;
        const emailSenders =
          fromSubscriptions !== undefined
            ? fromSubscriptions.emailSenders
            : input.emailSenders === undefined
              ? existing.emailSenders
              : input.emailSenders;
        const existingSubscriptions =
          RoutineSubscriptionsSchema.safeParse(existing.subscriptions).data ?? [];
        const existingNonLegacy = existingSubscriptions.filter(isNonLegacySubscription);
        const nextNonLegacy =
          input.subscriptions !== undefined
            ? input.subscriptions.filter(isNonLegacySubscription)
            : existingNonLegacy;
        const addsNonLegacyEvent =
          input.subscriptions !== undefined &&
          nextNonLegacy.length > 0 &&
          stableStringify(nextNonLegacy) !== stableStringify(existingNonLegacy);
        // Webhook, GitHub, email, Space event, and app trigger deliveries run as the bot's creator and select only their routines.
        if (
          ((webhookEnabled && !existing.webhookEnabled) ||
            (githubEnabled && !existing.githubEnabled) ||
            (emailSenders && emailSenders !== existing.emailSenders) ||
            addsNonLegacyEvent) &&
          existing.userId !== bot.userId
        ) {
          throw new ClientError(
            "FORBIDDEN",
            "Only the bot's creator can add a webhook, GitHub, email, Space event, or app trigger to its routines.",
          );
        }
        if (emailSenders && emailSenders !== existing.emailSenders) {
          await assertEmailTrigger(deps.prisma, deps.env.inboundEmailDomain, bot.id);
        }
        if (input.subscriptions !== undefined) {
          await assertAppTriggerSubscriptions(deps, context.actor, input.subscriptions);
        }
        const triggers = {
          subscriptions: nextNonLegacy,
          webhookEnabled,
          githubEnabled,
          messageProvider,
          emailSenders,
          watch,
        };
        const requestedFilters = fromSubscriptions?.eventFilters ?? input.eventFilters;
        const filterIssue =
          requestedFilters && routineEventFiltersIssue(requestedFilters, triggers);
        if (filterIssue) throw new ClientError("BAD_REQUEST", filterIssue.message);
        const eventFilters = eventFiltersAfterUpdate(
          existing,
          requestedFilters,
          triggers,
          input.watch !== undefined,
        );
        const touchesEvents =
          input.subscriptions !== undefined ||
          input.webhookEnabled !== undefined ||
          input.githubEnabled !== undefined ||
          input.messageProvider !== undefined ||
          input.emailSenders !== undefined ||
          eventFilters !== undefined;
        const nextSubscriptions = touchesEvents
          ? (input.subscriptions ??
            mergeSubscriptionsWithLegacy(existingNonLegacy, {
              webhookEnabled,
              githubEnabled,
              messageProvider,
              emailSenders: RoutineEmailSendersSchema.safeParse(emailSenders).data ?? null,
              eventFilters:
                eventFilters ??
                RoutineEventFiltersSchema.safeParse(existing.eventFilters).data ??
                {},
            }))
          : undefined;
        const modelProvider =
          input.modelProvider === undefined ? existing.modelProvider : input.modelProvider;
        const modelId = input.modelId === undefined ? existing.modelId : input.modelId;
        const hasModel = Boolean(modelProvider && modelId);
        const modelChanged =
          canonicalPiProviderId(modelProvider ?? "") !==
            canonicalPiProviderId(existing.modelProvider ?? "") || modelId !== existing.modelId;
        const touchesModel =
          input.modelProvider !== undefined ||
          input.modelId !== undefined ||
          input.thinkingLevel !== undefined;
        if (Boolean(modelProvider) !== Boolean(modelId)) {
          throw new ORPCError("BAD_REQUEST", {
            message: "Model provider and model id must both be set or both cleared",
          });
        }
        if (input.thinkingLevel && !hasModel) {
          throw new ORPCError("BAD_REQUEST", { message: "Pick a model for this routine first" });
        }
        // A thinking level belongs to a model, so changing the model resets it.
        const thinkingLevel = !hasModel
          ? null
          : input.thinkingLevel === undefined
            ? modelChanged
              ? null
              : existing.thinkingLevel
            : input.thinkingLevel;
        if (
          active &&
          (modelChanged ||
            input.active === true ||
            input.subscriptions !== undefined ||
            input.messageProvider !== undefined ||
            input.webhookEnabled !== undefined ||
            input.githubEnabled !== undefined ||
            input.emailSenders !== undefined)
        )
          await assertRoutineTriggers(
            deps.prisma,
            existing,
            modelProvider ?? bot.modelProvider,
            triggers,
          );
        const validatedCli = modelChanged
          ? await assertRoutineModel(deps, context.actor, { modelProvider, modelId }, codexCatalog)
          : undefined;
        // A stored watch that no longer reads is still the routine's trigger until it is replaced.
        const keepsUnreadableWatch = input.watch === undefined && existing.watch != null && !watch;
        let binding =
          input.watch?.kind === "tool" &&
          previousWatch?.kind === "tool" &&
          input.watch.tool === previousWatch.tool
            ? watchBinding(existing)
            : undefined;
        if (active && transferredToolWatch(input.watch === undefined ? existing.watch : binding))
          throw new ClientError("BAD_REQUEST", TRANSFERRED_WATCH_ERROR);
        const watchChanged =
          input.watch !== undefined &&
          stableStringify(input.watch) !== stableStringify(previousWatch);
        const watchFilterChanged =
          eventFilters !== undefined &&
          stableStringify(eventFilters.watch) !==
            stableStringify(RoutineEventFiltersSchema.safeParse(existing.eventFilters).data?.watch);
        const sameMcpEvent =
          watch?.kind === "mcp" &&
          previousWatch?.kind === "mcp" &&
          stableStringify(watch.mcpEvent) === stableStringify(previousWatch.mcpEvent);
        // A restock watch of the same page and variant keeps the stock it last saw.
        const sameRestockTarget =
          watch?.kind === "restock" &&
          previousWatch?.kind === "restock" &&
          watch.url === previousWatch.url &&
          watch.variant === previousWatch.variant;
        if (input.watch && !sameMcpEvent && !binding?.routeKey && !binding?.installId)
          binding = await validateWatch(input.watch, context.actor, bot);
        if (
          crons.length === 0 &&
          !webhookEnabled &&
          !githubEnabled &&
          !messageProvider &&
          !emailSenders &&
          nextNonLegacy.length === 0 &&
          !watch &&
          !keepsUnreadableWatch
        ) {
          throw new ORPCError("BAD_REQUEST", { message: ROUTINE_TRIGGER_REQUIRED });
        }
        if ((watch || keepsUnreadableWatch) && crons.length > 0) {
          throw new ORPCError("BAD_REQUEST", {
            message: "A change trigger checks on its own interval; remove the schedule",
          });
        }
        if (hasMixedOneShotSchedule(crons)) {
          throw new ORPCError("BAD_REQUEST", {
            message: "A one-time schedule can't be combined with other schedules.",
          });
        }
        if (active && isOneShotRoutineCrons(crons)) {
          if (!isOneShotRoutineCrons(existing.crons)) {
            throw new ORPCError("BAD_REQUEST", {
              message: "One-shot schedules must be created from chat.",
            });
          }
          if (!existing.nextRunAt && existing.lastRunAt) {
            throw new ORPCError("BAD_REQUEST", {
              message: "This one-shot already ran.",
            });
          }
        }
        const scheduleChanged =
          (!existing.active && active) ||
          (input.crons !== undefined &&
            JSON.stringify(input.crons) !== JSON.stringify(existing.crons)) ||
          (input.timezone !== undefined && input.timezone !== existing.timezone);
        const endsAt =
          input.endsAt === undefined
            ? routineEndInZone(existing.endsAt, existing.timezone, timezone)
            : input.endsAt === null
              ? null
              : new Date(input.endsAt);
        const endChanged = endsAt?.getTime() !== existing.endsAt?.getTime();
        const onLastRun = routineEnded(existing);
        const resumes = !existing.nextRunAt && (!onLastRun || endChanged);
        const recalculatedNextRunAt =
          crons.length > 0 &&
          !isOneShotRoutineCrons(crons) &&
          (scheduleChanged || (active && resumes))
            ? onLastRun
              ? runBeforeEnd(nextRoutineDate(crons, timezone), endsAt)
              : nextRoutineDate(crons, timezone)
            : null;
        let armedOneShotAt: Date | null = null;
        if (active && isOneShotRoutineCrons(crons) && !existing.nextRunAt && !existing.lastRunAt) {
          if (!input.runAt) {
            throw new ORPCError("BAD_REQUEST", {
              message: "Add a run time for this one-shot.",
            });
          }
          const parsed = new Date(input.runAt);
          if (!Number.isFinite(parsed.getTime()) || parsed.getTime() <= Date.now()) {
            throw new ORPCError("BAD_REQUEST", {
              message: "Run time must be in the future.",
            });
          }
          armedOneShotAt = parsed;
        } else if (input.runAt !== undefined) {
          throw new ORPCError("BAD_REQUEST", {
            message: "A run time is only for one-shots that have not run yet.",
          });
        }
        const nextRunAt = !active
          ? null
          : watch || keepsUnreadableWatch
            ? // Turning a watch on, or changing it, checks right away; otherwise keep its rhythm.
              !existing.active || watchChanged || watchFilterChanged || resumes
              ? firstWatchCheck()
              : existing.nextRunAt
            : crons.length === 0
              ? null
              : isOneShotRoutineCrons(crons)
                ? (armedOneShotAt ?? existing.nextRunAt)
                : (recalculatedNextRunAt ?? existing.nextRunAt);
        const endError = routineEndError(
          {
            endsAt,
            crons,
            watch: keepsUnreadableWatch ? existing.watch : watch,
            nextRunAt,
            events: hasRoutineEvents(triggers),
          },
          {
            end: input.endsAt !== undefined && endChanged,
            nextRun: endChanged || nextRunAt?.getTime() !== existing.nextRunAt?.getTime(),
          },
        );
        if (endError) throw new ClientError("BAD_REQUEST", endError);
        // What a watch read is not the owner's words, so it never runs as a turn in the chat.
        const inChat = watch ? false : input.inChat;
        const computerPromptHash =
          input.useComputer === undefined
            ? undefined
            : input.useComputer
              ? await approveComputerPrompt({
                  ...existing,
                  // The text the owner's editor showed, never a stored one they may not have seen.
                  prompt: input.prompt,
                  botUserId: bot.userId,
                  botDisabledBuiltinTools: bot.disabledBuiltinTools,
                })
              : null;
        const writesSchedule = nextRunAt?.getTime() !== existing.nextRunAt?.getTime();
        // An explicit on/off must not undo an enable, a disable or a finished one-shot that landed
        // after the read; neither may a schedule change computed from the old on/off state.
        const writesActive =
          input.active !== undefined || scheduleChanged || watchChanged || watchFilterChanged;
        // Re-check the parent in the write itself so an archive that lands after the read wins.
        // Model and schedule patches must also match the snapshot they were computed from, so a
        // tick that fired after the read is not rewound onto an occurrence that already ran.
        const writeRoutine = (client: Prisma.TransactionClient) =>
          client.routine.update({
            where: {
              id: existing.id,
              bot: { archivedAt: null },
              // Optimistic fence: every write must match the snapshot it was
              // computed from, so concurrent edits never silently overwrite
              // each other's prompt/name/notify/any other field.
              updatedAt: existing.updatedAt,
              ...(touchesModel
                ? {
                    modelProvider: existing.modelProvider,
                    modelId: existing.modelId,
                    thinkingLevel: existing.thinkingLevel,
                  }
                : {}),
              ...(writesSchedule ? { nextRunAt: existing.nextRunAt } : {}),
              ...(writesActive ? { active: existing.active } : {}),
            },
            data: {
              name: input.name,
              prompt: input.prompt,
              crons: input.crons,
              timezone: input.timezone,
              active: input.active,
              // An explicit on or off is the member's own choice, so a restore must not undo it.
              ...(input.active !== undefined ? { resumeOnRestore: false } : {}),
              notify: input.notify,
              inChat,
              sendToMessagingApp: input.sendToMessagingApp,
              // Changing the prompt without this clears it (see the routines table's trigger).
              ...(computerPromptHash === undefined ? {} : { computerPromptHash }),
              // compat-shim(after v0.42.0): dual-write canonical subscriptions alongside legacy columns.
              ...(nextSubscriptions === undefined
                ? {}
                : { subscriptions: nextSubscriptions as Prisma.InputJsonValue }),
              webhookEnabled: fromSubscriptions?.webhookEnabled ?? input.webhookEnabled,
              githubEnabled: fromSubscriptions?.githubEnabled ?? input.githubEnabled,
              messageProvider:
                fromSubscriptions !== undefined
                  ? fromSubscriptions.messageProvider
                  : input.messageProvider,
              emailSenders:
                fromSubscriptions !== undefined
                  ? fromSubscriptions.emailSenders
                  : input.emailSenders,
              eventFilters: eventFilters as Prisma.InputJsonValue | undefined,
              ...(touchesModel ? { modelProvider, modelId, thinkingLevel } : {}),
              // Changing an MCP watch's interval preserves its subscription cursor.
              ...(input.watch === undefined
                ? {}
                : {
                    watch: input.watch
                      ? ({ ...input.watch, ...binding } as Prisma.InputJsonValue)
                      : Prisma.DbNull,
                  }),
              ...(watchChanged && !sameMcpEvent && !sameRestockTarget
                ? { watchState: Prisma.DbNull }
                : {}),
              ...(writesSchedule ? { nextRunAt } : {}),
              ...(endChanged ? { endsAt } : {}),
            },
          });
        const approvingComputer = typeof computerPromptHash === "string";
        const write = saveInboundTrigger(
          deps.prisma,
          active && hasRoutineEvents(triggers) ? { ...existing, modelProvider } : null,
          async (tx) => {
            if (validatedCli) await lockValidatedCliConnection(tx, validatedCli);
            if (approvingComputer) {
              // Recheck pairing under the device-change lock before recording approval.
              await lockOwnerComputerApproval(tx, existing.userId);
              if (!(await deps.userDevices?.pairedSince(existing.userId))) {
                throw new ClientError("BAD_REQUEST", "This routine can't use your computer.");
              }
              // The rename trigger clears unchanged approvals, so approve afresh from none.
              await tx.$executeRaw`UPDATE "routines" SET "computerPromptHash" = NULL WHERE "id" = ${existing.id}`;
            }
            return writeRoutine(tx);
          },
          approvingComputer || Boolean(validatedCli),
        );
        const row = await write.catch(async (error: unknown) => {
          if (isRecordNotFound(error)) {
            if (
              await deps.prisma.routine.findFirst({
                where: {
                  id: existing.id,
                  spaceId: context.actor.spaceId,
                  bot: { archivedAt: null },
                },
                select: { id: true },
              })
            ) {
              throw new ClientError("CONFLICT", "Routine changed; retry.");
            }
            throw new ClientError("NOT_FOUND", "Not Found");
          }
          throw error;
        });
        if (bot.thread && (!existing.memberUserId || isPrivateBot(bot))) {
          await deps.events.append({
            spaceId: context.actor.spaceId,
            threadId: bot.thread.id,
            botId: bot.id,
            type: "routine.updated",
            payload: { routineId: row.id, active: row.active },
          });
        }
        const scheduleNeedsSync =
          existing.active !== row.active ||
          scheduleChanged ||
          watchChanged ||
          existing.nextRunAt?.getTime() !== row.nextRunAt?.getTime() ||
          (!existing.nextRunAt && !!row.nextRunAt);
        if (scheduleNeedsSync) {
          if (row.active && row.nextRunAt) {
            await deps.jobs.enqueue(routineWakeupJob(row.id, row.nextRunAt));
          } else {
            await deps.jobs.cancel(routineJobKey(row.id));
          }
        }
        if (existing.active !== row.active) {
          deps.analytics?.capture(context.actor.userId, {
            name: "routine_toggled",
            active: row.active,
          });
        }
        if (routineEdited(existing, row)) {
          await postRoutineNotice(deps, {
            ...routineNoticeTarget(existing),
            change: routineEditChange(existing, row),
            name: row.name,
            routine: {
              webhookEnabled: row.webhookEnabled,
              githubEnabled: row.githubEnabled,
              active: row.active,
            },
          });
        }
        if (
          deps.appTriggers &&
          (existingNonLegacy.some((sub) => sub.kind === "app") ||
            nextNonLegacy.some((sub) => sub.kind === "app"))
        ) {
          await bestEffort(
            "reconcile app triggers after routine update",
            deps.appTriggers.reconcileForOwner(context.actor.spaceId, existing.userId),
          );
        }
        return await routineView(deps, context.actor, row, new Map([[bot.id, bot.userId]]));
      }),
      remove: authed.routines.remove.handler(async ({ context, input }) => {
        // Any member can delete a routine, as they can turn it off.
        const existing = await deps.prisma.routine.findFirst({
          where: {
            id: input.routineId,
            spaceId: context.actor.spaceId,
            AND: [routineActorVisibleWhere(context.actor.userId)],
          },
        });
        if (!existing) throw new IsolationError();
        // A routine's creator can always delete their own routine even if downgraded or removed.
        if (existing.userId !== context.actor.userId) {
          const bot = await repos.getBot(context.actor, existing.botId, { includeArchived: true });
          await assertCanChangeBot(deps.prisma, context.actor, bot, { ignorePrivateMode: true });
        }
        await deps.prisma.routine.delete({ where: { id: existing.id } });
        if (
          deps.appTriggers &&
          RoutineSubscriptionsSchema.safeParse(existing.subscriptions).data?.some(
            (sub) => sub.kind === "app",
          )
        ) {
          await bestEffort(
            "reconcile app triggers after routine delete",
            deps.appTriggers.reconcileForOwner(context.actor.spaceId, existing.userId),
          );
        }
        deps.analytics?.capture(context.actor.userId, { name: "routine_deleted" });
        await deps.jobs.cancel(routineJobKey(existing.id));
        await postRoutineNotice(deps, {
          ...routineNoticeTarget(existing),
          change: "deleted",
          name: existing.name,
        });
        return { ok: true as const };
      }),
      testRun: authed.routines.testRun.handler(({ context, input }) =>
        runNow(context.actor, input.routineId, input.clientNonce),
      ),
      runFromPage: authed.routines.runFromPage.handler(({ context, input }) =>
        runNow(context.actor, input.routineId, `page-action:${input.clientNonce}`, input),
      ),
    },
  };
}
