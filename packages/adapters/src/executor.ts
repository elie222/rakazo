import type { AgentRunRequest, ComputerRef, SemanticMemoryProvider } from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY, runContinueJob } from "@rakazo/adapter-kit";
import type { MessageBlock, RunStatus, StoredServiceCredentials } from "@rakazo/contracts";
import { DEFAULT_CODE_MODE, disabledBuiltinToolSet } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  botMessageAllowsSilence,
  expandSkillReferencesInPrompt,
  formatSkillRunPrompt,
  formatSkillsCatalogInstruction,
  isCallClientNonce,
  isMessagingChannelRun,
  isOwnerStartedRun,
  isTerminal,
  messagingChannelId,
  messagingChannelPrivacyBlock,
  messagingDmSurfaceNote,
  nonOwnerChatPrivacyBlock,
  promptInvokesSkill,
  redactSecrets,
  renderBotDirectory,
  userTurnMessageForRun,
} from "@rakazo/core";
import type { ThreadEvents } from "@rakazo/db";
import {
  accountDeactivated,
  activateModelCredentialKey,
  appendEventInTransaction,
  appliedModelRole,
  availableInSpace,
  cancelDeactivatedAccountRuns,
  cancelRunsInTransaction,
  createPendingSteeringRun,
  createToolLimitContinuation,
  effectiveMemoryScope,
  isPartialReplyClientNonce,
  listModelCredentialKeys,
  loadRunHistoryMessages,
  loadRunTurnCheckpoint,
  markModelCredentialKeyFailed,
  orderModelCredentialKeysForUse,
  parseComputerMode,
  RunHistoryWriteError,
  readRunTimingFields,
  recordAuditEvent,
  recordUsage,
  settleReleasedTakeoverCards,
  teamChatRunFromOwner,
} from "@rakazo/db";
import { enrichLogContext, getLogger } from "@rakazo/logging";
import { formatAgentEnvironmentInstruction } from "./agent-environment.js";
import {
  APIFY_GET_DATASET_TOOL_NAME,
  APIFY_LIST_ACTORS_TOOL_NAME,
  APIFY_RUN_ACTOR_TOOL_NAME,
  buildApifyTools,
  runApifyTool,
} from "./apify-tools.js";
import { createApprovedEffectReplayQueue } from "./approval-effect.js";
import { PARTIAL_REPLY_NOTE } from "./automated-messages.js";
import { backgroundHelpersAllowed } from "./background-helpers.js";
import { loadBotMessageContext } from "./bot-messages.js";
import { webProviderForBot } from "./bot-proxy.js";
import {
  commandCredentialRedactions,
  loadBotCommandEnvironment,
  loadLoginPasswordRedactions,
  loadRunCodeRedactions,
  loadRunLoginRedactions,
} from "./bot-secrets.js";
import { createBrowserProvider } from "./browser-provider-factory.js";
import { partitionTools } from "./builtin-tool-bridge.js";
import { agentConnectionTools, builtinAgentTools } from "./builtin-tools.js";
import { cloudAgentsEnabled } from "./cloud-agent-factory.js";
import {
  buildCodeModeTool,
  CODE_MODE_TOOL_NAME,
  executeCodeMode,
  formatCodeModeToolResult,
} from "./code-mode.js";
import { mergeConnectedPlugins, needsLivePluginSync } from "./composio-connector.js";
import { diskNoteInstruction, recordComputerDisk } from "./computer-disk.js";
import { scheduleComputerSleep } from "./computer-idle.js";
import type { ComputerExecutionLease } from "./computer-lifecycle.js";
import {
  acquireComputerExecutionLease,
  acquireDedicatedScreenLeaseFence,
  ComputerBusyError,
  provisionComputer,
  releaseComputerExecutionLease,
  renewComputerExecutionLease,
  screenLeaseIdForRun,
} from "./computer-lifecycle.js";
import {
  computerCheckpointResolver,
  isLostPinnedModel,
  PINNED_COMPUTER_MODEL_LOST_RUN_ERROR,
  resolveComputerRunModel,
} from "./computer-model-settings.js";
import { teamWorkspaceInstruction } from "./computer-support.js";
import { checkpointRunComputerWorkspace } from "./computer-workspace.js";
import { createConfiguredDecision } from "./configured-decision.js";
import { createConfiguredDocuments } from "./configured-documents.js";
import {
  connectedContext,
  loadLivePluginSlugs,
  persistLivePluginConnections,
  selectRunConnections,
} from "./connection-context.js";
import { formatCurrentTimeInstruction, previousMessageAt } from "./current-time.js";
import { resolveDeploymentModel } from "./deployment-model.js";
import type { ExecutorDeps } from "./executor-deps.js";
import type { FleetRun } from "./fleet-tools.js";
import { loadBotGroupDirectory, loadGroupContext } from "./group-handoff.js";
import {
  formatCompactedSummary,
  formatRecalledMemory,
  historyWindowSize,
  LEGACY_HISTORY_WINDOW_SIZE,
  MAX_RECALLED_MEMORIES,
  selectCompactedHistory,
} from "./history-compaction.js";
import {
  historySpeaker,
  loadSpacePeople,
  loadThreadSpeakers,
  neutralizeSpeakerLabels,
  personSpeaker,
} from "./history-speakers.js";
import { createHostRestarter } from "./host-restart.js";
import { createMediaGenerationProvider } from "./media-generation-factory.js";
import { loadAgentMemoryContextWithTaint } from "./memory-context.js";
import { latestEndedDate } from "./memory-expiry.js";
import { resolveMemberMainModel, selectConfiguredModel } from "./model-roles.js";
import { parseModelSecret } from "./model-secret.js";
import {
  defaultCatalogModelId,
  findConnectedModelCredential,
  PINNED_PROVIDER_NOT_CONNECTED,
  pinnedModelCredentialError,
  runModelChoice,
} from "./model-selection.js";
import { modelAcceptsImageInput } from "./model-vision.js";
import {
  buildMonidTools,
  MONID_BALANCE_TOOL_NAME,
  MONID_DISCOVER_TOOL_NAME,
  MONID_INSPECT_TOOL_NAME,
  MONID_RUN_TOOL_NAME,
  runMonidTool,
} from "./monid-tools.js";
import { usesNativeShell } from "./native-shell.js";
import type { CandidateReviewFinding } from "./open-code-review.js";
import {
  buildOpenCodeReviewTools,
  OCR_REVIEW_TOOL_NAME,
  OCR_SCAN_TOOL_NAME,
  runOpenCodeReview,
  runOpenCodeScan,
} from "./open-code-review.js";
import { createPaidServiceProvider } from "./paid-services-factory.js";
import { paymentWalletConnected } from "./payment-wallets.js";
import { restoreComputerModels } from "./pi-runtime-computer-mode.js";
import { spentToolCallBudget } from "./pi-runtime-tools.js";
import { loadPurchaseRedactions } from "./purchase-service.js";
import { loadReplyContext, messageToAgentHistoryText } from "./reply-context.js";
import { backOffRoutineAfterAccountError } from "./routine-backoff.js";
import { lastRoutineRunInstruction, routineEnded } from "./routine-end.js";
import { lateRoutineRunDueAt, lateRoutineRunInstruction } from "./routine-lateness.js";
import { lazyRunComputer } from "./run-computer.js";
import type {
  RunComputerUseState,
  RunContext,
  RunLeaseState,
  RunningHelper,
  RunState,
} from "./run-context.js";
import { restoreTurnCheckpointEffects, settleRunningHelpers } from "./run-context.js";
import { APPROVED_EFFECT_REPLAY_ORDER, buildApprovalContinuation } from "./run-effects.js";
import {
  BOT_DIRECTORY_LIMIT,
  botEmailInstruction,
  dockerComputerToolInstruction,
  persistentComputerInstruction,
  runIdentityInstruction,
  threadContextForRun,
  userTurnInstructions,
  voiceCallInstruction,
} from "./run-instructions.js";
import {
  claimRun,
  createRunWorkspaceCheckpoint,
  failRunBeforeTurn,
  finishRunAttempt,
  mayOpenModelStream,
  renewRunLease,
  requeueComputerRun,
  retryRunSetup,
  runEndedForThisWorker,
} from "./run-lifecycle.js";
import { withRunLease } from "./run-messages.js";
import {
  modelCreditBillingEnabled,
  resolveConnectedRunModel,
  resolvedModelRunFields,
  resolveRunModel,
  runtimeFallbackModel,
} from "./run-model.js";
import { runModelBackups, startRunModel } from "./run-model-start.js";
import { createReplyState } from "./run-progress.js";
import { trackRunPromptVersion } from "./run-prompt-version.js";
import {
  DELEGATED_EMPTY_NOTICE,
  GROUP_UNADDRESSED_REPLY_GUIDANCE,
  runAllowsSilentEmpty,
  runReplyGuidance,
  runReplyMode,
} from "./run-replies.js";
import {
  notifyRoutineRetryAttemptsExhausted,
  retryRoutineRun,
  wakeRoutine,
} from "./run-routines.js";
import {
  BUILTIN_AGENT_TOOL_NAMES,
  followUpsOffered,
  offeredFleetTools,
  offersAgentConnectionTools,
  selectBuiltinToolsForRun,
} from "./run-tool-selection.js";
import { applyTool } from "./run-tools.js";
import { historyMyChatsAllowed } from "./run-tools-memory.js";
import type { UserComputerState } from "./run-tools-user-computer.js";
import { USER_COMPUTER_SHELL_TOOL, userComputerOwner } from "./run-tools-user-computer.js";
import { createRunTrustLoaders } from "./run-trust.js";
import { completeRun, consumeRunEvents, failRun, handoffEndedTurn } from "./run-turn.js";
import {
  claimRunSteering,
  loadCurrentTurnImages,
  missingTurnImagesInstruction,
  RECENT_TURN_IMAGE_TURNS,
  withRecentTurnImages,
} from "./run-turn-images.js";
import { loadAgentScratchpadContext } from "./scratchpad-context.js";
import { inferScript } from "./scripted-runtime.js";
import { loadServiceCredentials } from "./service-credentials.js";
import { loadSharedSpaceNote } from "./shared-space-note.js";
import { builtinAgentSkillRecords, listAgentSkillRecords } from "./skill-tools.js";
import {
  filterStrategicInitiativeTools,
  isStrategicInitiativeRun,
} from "./strategic-initiative.js";
import {
  buildSystemResourcesTools,
  runSystemResourcesTool,
  SYSTEM_CLEANUP_TOOL_NAME,
  SYSTEM_RESOURCES_TOOL_NAME,
} from "./system-resources-tools.js";
import {
  refreshTakeoverContinuePlan,
  takeoverCheckpointOf,
  takeoverContinuePlan,
} from "./takeover-resume.js";
import { TASK_CATALOG_GUIDANCE } from "./task-catalog.js";
import { parsePlaybook } from "./teaching-session.js";
import {
  createEarlierFileQueue,
  currentTurnFilesInstruction,
  listCurrentTurnFiles,
  listRecentThreadFiles,
  materializeCurrentTurnFiles,
  materializeEarlierFiles,
  materializeRecentThreadFiles,
  recentThreadFilesInstruction,
} from "./thread-artifacts.js";
import { loadAgentTicketContext } from "./ticket-context.js";
import { appendToolCompletionAudit, toolCompletionOutcome } from "./tool-completion-audit.js";
import { toolResultFingerprint } from "./tool-loop.js";
import { restoreTurnCheckpoint } from "./turn-checkpoint.js";
import { createWebProvider } from "./web-provider-factory.js";

/** Same reach as the MCP connector: usable servers assigned to the bot or shared with every bot. */
async function verbatimMcpServersForRun(
  prisma: ExecutorDeps["prisma"],
  scope: { botId: string; spaceId: string; userId: string },
) {
  if (!prisma.mcpServer?.findMany) return undefined;
  const servers = await prisma.mcpServer.findMany({
    where: {
      verbatimResults: true,
      enabled: true,
      ...availableInSpace(scope),
      AND: [{ OR: [{ allBots: true }, { assignments: { some: { botId: scope.botId } } }] }],
    },
    select: { id: true, slug: true },
  });
  if (!servers?.length) return undefined;
  return { ids: servers.map((server) => server.id), slugs: servers.map((server) => server.slug) };
}

/**
 * The attempt row a failed setup retries under. Setup can fail before its attempt row was
 * created, and a write that failed may still have committed with only its reply lost, so an
 * existing row for this fence is reused rather than a second one being added.
 */
async function setupAttemptId(deps: ExecutorDeps, runId: string, fence: number): Promise<string> {
  // The database may be the thing that failed, so neither lookup may throw. The retry path
  // needs an id it can mark; a row it cannot find or create only costs that marker, and the
  // run itself is still requeued.
  const existing = await deps.prisma.attempt
    .findFirst({ where: { runId, fence }, select: { id: true } })
    .catch(() => null);
  if (existing) return existing.id;
  const created = await deps.prisma.attempt
    .create({ data: { runId, fence, status: "running" }, select: { id: true } })
    .catch(() => null);
  return created?.id ?? "";
}

export function createRunExecutor(executorDeps: ExecutorDeps) {
  const contextStrategy = executorDeps.contextStrategy ?? DEFAULT_CONTEXT_STRATEGY;
  const web = executorDeps.web ?? createWebProvider();
  const mediaGeneration = executorDeps.mediaGeneration ?? createMediaGenerationProvider();
  const paidServices = executorDeps.paidServices ?? createPaidServiceProvider();
  const decisions = executorDeps.decisions ?? createConfiguredDecision();
  const hostRestart = executorDeps.hostRestart ?? createHostRestarter();
  const documents = executorDeps.documents ?? createConfiguredDocuments();
  const browser =
    executorDeps.browser ?? createBrowserProvider(undefined, { sandbox: executorDeps.sandbox });
  const cloudAgent = executorDeps.cloudAgent;
  const resolveConnectedModel = resolveConnectedRunModel.bind(undefined, executorDeps);

  // Run-scoped connector state (installed MCP sessions) outlives one attempt
  // but not its run, so the session side owns the lifetime: the connector ends
  // it when this worker observes the run's end, and bounds the rest itself.
  const endRunConnectorState = (runId: string) => executorDeps.connector?.endRun?.(runId);
  // Every terminal outcome funnels through finalizeRun — completion, failure,
  // the tool-loop stop and pre-turn failures — but only the attempt that still
  // owns the run finalizes it. A fenced-out attempt must not end the run's
  // state while a newer attempt of this run still needs it; whether it may end
  // it depends on the run row, not on this attempt. A rejected finalizeRun left
  // the run unfinished, so its state survives the retry.
  const events: ThreadEvents = {
    ...executorDeps.events,
    finalizeRun: async (input) => {
      const result = await executorDeps.events.finalizeRun(input);
      if (result || (await runEndedForThisWorker(executorDeps.prisma, input))) {
        endRunConnectorState(input.runId);
      }
      return result;
    },
  };
  const baseDeps: ExecutorDeps = { ...executorDeps, events };
  return {
    resolveConnectedModel,
    contextStrategy,
    resolveModel: resolveRunModel.bind(undefined, baseDeps),
    wakeRoutine: wakeRoutine.bind(undefined, baseDeps),
    notifyRoutineRetryAttemptsExhausted: notifyRoutineRetryAttemptsExhausted.bind(
      undefined,
      baseDeps,
    ),
    retryRoutineRun: retryRoutineRun.bind(undefined, baseDeps),

    async continueRun(runId: string, workerId: string, onRunStarted?: () => void) {
      let deps = baseDeps;
      // A stopping process must not claim work it cannot finish. The row stays
      // queued or expired for a worker that is still running.
      if (deps.shutdownSignal?.aborted) return;
      const run = await deps.prisma.run.findUnique({
        where: { id: runId },
        include: { routine: { select: { name: true } } },
      });
      if (!run) return;
      // Logs and security events raised by this run's tools name its account and space.
      enrichLogContext({
        "run.id": runId,
        "bot.id": run.botId,
        "thread.id": run.threadId,
        "space.id": run.spaceId,
        ...(run.userId ? { "user.id": run.userId } : {}),
      });
      if (isTerminal(run.status as RunStatus)) {
        // Finalized elsewhere (cancelled while waiting, another worker): this
        // worker's run-scoped state for it may end now; until a next touch, the
        // connector's own idle bound holds it.
        endRunConnectorState(runId);
        return;
      }
      // Every way work reaches a bot ends here, so a deactivated account's run stops before it starts.
      if (await accountDeactivated(deps.prisma, run.userId)) {
        // Nothing cancelled: the owner is back (or the run already ended), so carry on.
        if (await cancelDeactivatedAccountRuns(deps.prisma, deps.events, run.userId, runId)) return;
      }
      if (await cancelRunOfFormerMember(deps, run)) return;
      let { resumeCheckpoint, heldForTakeover, takeoverResume } = takeoverContinuePlan(run);

      const claimed = await claimRun(deps, run, workerId);
      if (!claimed) return;
      const { fence, current } = claimed;
      // Setup before the turn (the bot lookup, the computer lease, the attempt row) can fail
      // after the claim, and nothing renews or releases the claim yet. Left unhandled, the
      // failure escapes with the run still marked running and no worker on it, so the user's
      // message shows the bot as working forever. Route it through the same retry path as any
      // other setup failure; the attempt row it needs is created here when the normal one
      // never ran.
      let attempt: { id: string };
      let computerLease: ComputerExecutionLease | null = null;
      let executionStartedAt: Date;
      let firstLateSince: Date | undefined;
      try {
        const leaseTarget = await deps.prisma.bot.findUniqueOrThrow({
          where: { id: run.botId },
          select: {
            computerId: true,
            computerSwitching: true,
            computer: { select: { scope: true } },
          },
        });
        if (!leaseTarget.computerId) throw new Error("Bot has no computer");
        // A background helper never uses the computer, so it neither waits for a switch nor holds
        // the bot's next turn.
        const backgroundHelper = run.trigger === BACKGROUND_HELPER_TRIGGER;
        if (leaseTarget.computerSwitching && !backgroundHelper) {
          await requeueComputerRun(deps, runId, workerId, fence, resumeCheckpoint, heldForTakeover);
          return;
        }
        if (takeoverResume) {
          try {
            await settleReleasedTakeoverCards(
              deps.prisma,
              {
                spaceId: run.spaceId,
                threadId: run.threadId,
                botId: run.botId,
                runId,
                reason: takeoverResume.checkpoint,
                lease: { owner: workerId, fence },
              },
              (threadId, seq) => deps.events.notify(threadId, seq),
            );
          } catch (error) {
            // A newer claim owns the run and its takeover cards.
            if (error instanceof RunHistoryWriteError) return;
            throw error;
          }
        }
        try {
          computerLease = backgroundHelper
            ? null
            : await acquireComputerExecutionLease(deps.prisma, {
                computerId: leaseTarget.computerId,
                runId,
                botId: run.botId,
                workerId,
                runFence: fence,
              });
          if (!computerLease && !backgroundHelper && leaseTarget.computer?.scope === "dedicated") {
            computerLease = await acquireDedicatedScreenLeaseFence(deps.prisma, {
              computerId: leaseTarget.computerId,
              runId,
              botId: run.botId,
              workerId,
              runFence: fence,
            });
          }
        } catch (error) {
          if (!(error instanceof ComputerBusyError)) throw error;
          // Maintenance or suspension sends no release, so only a held lease waits for one.
          const heldByAnotherRun = await deps.prisma.computerExecutionLease.findFirst({
            where: {
              computerId: leaseTarget.computerId,
              botId: run.botId,
              runId: { not: runId },
              expiresAt: { gt: new Date() },
            },
            select: { id: true },
          });
          await requeueComputerRun(
            deps,
            runId,
            workerId,
            fence,
            resumeCheckpoint,
            heldForTakeover,
            Boolean(heldByAnotherRun),
          );
          return;
        }
        // Resumed attempts keep the first start, so lateness reflects when the run began.
        executionStartedAt = current.startedAt ?? new Date();
        // Classified with the first start, so a retry, resume or later schedule edit keeps it.
        if (!current.startedAt && run.trigger === "routine" && run.routineId && run.clientNonce) {
          try {
            const routine = await deps.prisma.routine.findUnique({
              where: { id: run.routineId },
              select: { crons: true, timezone: true },
            });
            if (routine) firstLateSince = lateRoutineRunDueAt(run, routine, executionStartedAt);
          } catch {
            // Lateness is optional context; a lookup failure must not prevent a run.
          }
        }
        // Acquiring the computer can requeue a busy run. Count that wait as queue
        // time, and only stamp execution once this attempt can use its computer.
        const executionStarted = await deps.prisma.run.updateMany({
          where: { id: runId, status: "running", leaseOwner: workerId, leaseFence: fence },
          data: { startedAt: executionStartedAt, lateSince: firstLateSince },
        });
        if (executionStarted.count !== 1) {
          await releaseComputerExecutionLease(deps.prisma, computerLease).catch(() => undefined);
          return;
        }
        getLogger().info("run.execution_started", {
          ...(await readRunTimingFields(deps.prisma, runId)),
        });
        attempt = await deps.prisma.attempt.create({
          data: { runId, fence, status: "running" },
        });
      } catch (error) {
        await releaseComputerExecutionLease(deps.prisma, computerLease).catch(() => undefined);
        await retryRunSetup(
          deps,
          run,
          {
            // The attempt row the retry path needs may never have been created, and the failed
            // write may have committed with its reply lost: reuse this fence's row if it exists.
            id: await setupAttemptId(deps, runId, fence),
            workerId,
            fence,
          },
          {
            resumeCheckpoint,
            heldForTakeover,
            dispatchHandedOff: false,
            leaseValid: true,
            secrets: [...(deps.secrets ?? [])],
          },
          error,
        );
        return;
      }

      // A newer claim of this run now rejects this attempt's history writes.
      deps = withRunLease(deps, runId, { owner: workerId, fence });
      const lease: RunLeaseState = {
        valid: true,
        completed: false,
        lastCheckAt: 0,
        retainComputer: false,
      };
      const computerUse: RunComputerUseState = {
        reason: "none",
        tool: undefined,
        screenRelease: undefined,
        browserUsed: false,
      };
      let autoStopBrowserEnabled = true;
      let runAbortController: AbortController | null = null;
      const runningHelpers = new Map<string, RunningHelper>();
      const settleHelpers = () => settleRunningHelpers(deps, run, runningHelpers);

      let detachShutdown: (() => void) | undefined;
      const heartbeat = setInterval(() => {
        if (lease.completed) return;
        void Promise.all([
          renewRunLease(deps, runId, workerId, fence),
          renewComputerExecutionLease(deps.prisma, computerLease),
        ])
          .then(([runRenewed, computerRenewed]) => {
            if (lease.completed) return;
            if (!runRenewed || !computerRenewed) {
              lease.valid = false;
              runAbortController?.abort();
            }
          })
          .catch(() => {
            if (lease.completed) return;
            lease.valid = false;
            runAbortController?.abort();
          });
      }, 60_000);
      heartbeat.unref?.();
      const stopHeartbeatAfterCompletion = () => {
        lease.completed = true;
        clearInterval(heartbeat);
      };

      const runSecrets = [...deps.secrets];
      let dispatchHandedOff = false;
      try {
        // Durable run ownership and its heartbeat now carry recovery. Model,
        // integration and computer setup must not occupy a queue dispatch slot.
        onRunStarted?.();
        dispatchHandedOff = Boolean(onRunStarted);
        // A saved computer turn owns both identities. Resolve them before consulting
        // today's main selection, whose connection may have changed while paused.
        let turnCheckpoint: string | undefined;
        let checkpointLoadError: Error | undefined;
        try {
          turnCheckpoint = await loadRunTurnCheckpoint(deps.prisma, run);
        } catch (error) {
          checkpointLoadError =
            error instanceof Error ? error : new Error("Unsupported turn checkpoint");
        }
        const storedTurnCheckpoint = Boolean(turnCheckpoint);
        const resolveCheckpointModel = (
          provider: string,
          id: string,
          connectionId?: string,
          effort?: string,
        ) =>
          resolveConnectedModel(
            run,
            provider,
            id,
            (values) => runSecrets.push(...values),
            true,
            effort ?? null,
            connectionId,
          );
        const checkpointIdentity = { provider: run.modelProvider ?? "", id: run.modelId ?? "" };
        const checkpointModelResolver = computerCheckpointResolver(
          turnCheckpoint,
          checkpointIdentity,
          resolveCheckpointModel,
        );
        const savedComputerMode = checkpointModelResolver
          ? restoreTurnCheckpoint(turnCheckpoint!, checkpointIdentity).computerMode
          : undefined;
        let pinnedComputerModels: Awaited<ReturnType<typeof restoreComputerModels>> | undefined;
        let pinnedComputerFailure: string | undefined;
        if (savedComputerMode) {
          try {
            pinnedComputerModels = await restoreComputerModels(
              { resolveFallbackModel: checkpointModelResolver },
              savedComputerMode,
            );
          } catch (error) {
            // A paused turn whose model or account is gone cannot resume; retrying will not help.
            if (!isLostPinnedModel(error)) throw error;
            pinnedComputerFailure = PINNED_COMPUTER_MODEL_LOST_RUN_ERROR;
          }
        }
        const messagingSource =
          run.trigger === "messaging" && run.sourceMessageId
            ? await deps.prisma.message.findUnique({
                where: { id: run.sourceMessageId },
                select: { blocks: true, clientNonce: true },
              })
            : null;
        const sourceBlocks = messagingSource?.blocks as MessageBlock[] | undefined;
        const channelId = messagingChannelId(sourceBlocks);
        const messagingChannelRun = isMessagingChannelRun(run.trigger, sourceBlocks);
        const [
          bot,
          thread,
          messages,
          peerMessage,
          task,
          storedConnections,
          main,
          settings,
          configuredMemory,
          savedSkills,
          agentSkills,
          initialBotCommandEnvironment,
          savedLoginPasswordRedactions,
          purchaseRedactions,
          runLoginRedactions,
          runCodeRedactions,
        ] = await Promise.all([
          deps.prisma.bot.findUniqueOrThrow({
            where: { id: run.botId },
            include: { computer: true },
          }),
          deps.prisma.thread.findUniqueOrThrow({
            where: { id: run.threadId },
            include: {
              space: { select: { _count: { select: { memberships: true } } } },
            },
          }),
          loadRunHistoryMessages(deps.prisma, run, LEGACY_HISTORY_WINDOW_SIZE, channelId),
          run.trigger === "bot_message"
            ? loadBotMessageContext(deps.prisma, run.sourceMessageId)
            : Promise.resolve(undefined),
          deps.prisma.task.findUniqueOrThrow({ where: { id: run.taskId } }),
          deps.prisma.connection.findMany({
            where: { userId: run.userId, spaceId: run.spaceId },
            select: {
              id: true,
              connectorId: true,
              provider: true,
              providerRef: true,
              displayName: true,
              status: true,
            },
          }),
          pinnedComputerModels ? Promise.resolve(null) : resolveMemberMainModel(deps, run),
          deps.prisma.deploymentSettings.findUnique({
            where: { id: "default" },
          }),
          deps.memoryProviders.resolve(run.spaceId),
          deps.prisma.taughtSkill.findMany({
            where: { botId: run.botId, spaceId: run.spaceId, status: "saved" },
          }),
          listAgentSkillRecords(deps.prisma, {
            spaceId: run.spaceId,
            userId: run.userId,
          }),
          loadBotCommandEnvironment(deps.prisma, deps.secretStore, run),
          loadLoginPasswordRedactions(deps.prisma, deps.secretStore, run),
          deps.paymentWallet ? loadPurchaseRedactions(deps, run) : [],
          loadRunLoginRedactions(deps.prisma, deps.secretStore, run, run.id),
          loadRunCodeRedactions(deps.prisma, deps.secretStore, run, run.id),
        ]);
        // Team chat reaches people besides the owner, so their runs get a group channel's limits.
        const teamChatConversationId =
          run.trigger === "messaging" ? thread.externalConversationId : null;
        const nonOwnerChatRun =
          messagingChannelRun ||
          (teamChatConversationId
            ? !(await teamChatRunFromOwner(deps.prisma, {
                externalConversationId: teamChatConversationId,
                sourceClientNonce: messagingSource?.clientNonce,
              }))
            : false);
        const historySearchBeforeSeq =
          contextStrategy !== "current" && run.sourceMessageId
            ? (messages.find((message) => message.id === run.sourceMessageId)?.seq ??
              (
                await deps.prisma.message.findUnique({
                  where: { id: run.sourceMessageId, threadId: thread.id },
                  select: { seq: true },
                })
              )?.seq ??
              thread.nextMessageSeq)
            : thread.nextMessageSeq;
        // Encoded forms too: read_file redacts with these values before any shell command runs.
        runSecrets.push(...commandCredentialRedactions(initialBotCommandEnvironment));
        // A login filled in an earlier run may still be on its page, and anything this run reads
        // or is given may contain it, so every run hides its saved passwords before the model runs.
        runSecrets.push(
          ...savedLoginPasswordRedactions,
          ...purchaseRedactions,
          ...runLoginRedactions,
          ...runCodeRedactions,
        );
        const agentEnvironmentInstruction = formatAgentEnvironmentInstruction(
          initialBotCommandEnvironment,
        );
        // modelPinned distinguishes the captured choice from an attempt's recorded model.
        const modelChoice = runModelChoice(run, bot);
        const hasModelOverride = Boolean(modelChoice.modelProvider && modelChoice.modelId);
        const overrideCredential =
          !pinnedComputerModels && hasModelOverride && modelChoice.modelProvider
            ? await findConnectedModelCredential(
                deps.prisma,
                deps.secretStore,
                run,
                modelChoice.modelProvider,
                modelChoice.modelId,
              )
            : null;
        runAbortController = new AbortController();
        if (!lease.valid) runAbortController.abort();
        if (deps.shutdownSignal?.aborted) runAbortController.abort(deps.shutdownSignal.reason);
        const onShutdown = () => runAbortController?.abort(deps.shutdownSignal?.reason);
        deps.shutdownSignal?.addEventListener("abort", onShutdown);
        detachShutdown = () => deps.shutdownSignal?.removeEventListener("abort", onShutdown);
        const composioRows = storedConnections.filter(
          (connection) => connection.connectorId === "composio",
        );
        let liveSlugs: string[] = [];
        if (needsLivePluginSync(composioRows)) {
          const listing = await loadLivePluginSlugs(deps.listConnectedPluginSlugs, run.userId);
          if (listing.ok) {
            liveSlugs = listing.slugs;
            await persistLivePluginConnections(deps.prisma, run, composioRows, listing.slugs).catch(
              () => undefined,
            );
          }
        }
        const connectedComposio = mergeConnectedPlugins(composioRows, liveSlugs);
        const connectedPlugins = selectRunConnections(
          storedConnections,
          connectedComposio.map((connection) => connection.provider),
        );
        const context = {
          operationId: runId,
          traceId: runId,
          spaceId: run.spaceId,
          userId: run.userId,
          botId: bot.id,
          runId,
          screenLeaseId: screenLeaseIdForRun(computerLease, runId, fence),
          signal: runAbortController.signal,
          ...connectedContext(connectedPlugins),
          connectedProviders: connectedComposio.map((row) => row.provider),
        };
        // The bot's own proxy, when its owner picked one, replaces the shared web provider.
        const runWeb = await webProviderForBot(deps, bot, runSecrets, web);
        const memoryScope = configuredMemory
          ? effectiveMemoryScope(bot.memoryScope, configuredMemory.defaultScope)
          : null;
        const semanticMemory: SemanticMemoryProvider | null = configuredMemory?.provider ?? null;

        await deps.events.append({
          spaceId: run.spaceId,
          threadId: thread.id,
          botId: bot.id,
          type: "run.started",
          runId,
          payload: {
            trigger: run.trigger,
            routineId: run.routineId,
            ...(run.routine ? { routineName: run.routine.name } : {}),
          },
        });

        const discoveredPromise = deps.connector
          ? deps.connector.discoverTools(context)
          : Promise.resolve([]);
        // Awaited much later: if a step in between throws, an unhandled rejection here would
        // stop the process. Mark it handled now; the real await still sees the error.
        void discoveredPromise.catch(() => undefined);
        // Group threads and spaces several people share: who wrote each message, so the model can
        // tell the bots and the people apart. A personal space's direct chat stays plain turns.
        const people = await loadSpacePeople(
          deps.prisma,
          thread.space?._count.memberships ?? 0,
          run.userId,
          messages,
        );
        const speakers = await loadThreadSpeakers(
          deps.prisma,
          thread,
          { spaceId: run.spaceId, bot },
          messages,
          people,
        );
        const threadContext = threadContextForRun(
          run.trigger,
          {
            messages: [...messages].reverse().map((m) => {
              const speaker = historySpeaker(speakers, m);
              // In a group, turns from several speakers are joined, so no line may pose as a label.
              const text = speakers
                ? neutralizeSpeakerLabels(messageToAgentHistoryText(m))
                : messageToAgentHistoryText(m);
              return {
                id: m.id,
                createdAt: m.createdAt?.toISOString(),
                seq: m.seq,
                role: (m.role === "user" ? "user" : m.role === "system" ? "system" : "assistant") as
                  | "user"
                  | "assistant"
                  | "system",
                ...(speaker ? { speaker } : {}),
                waiting: m.steeringMessages.length > 0,
                content: isPartialReplyClientNonce(m.clientNonce)
                  ? `${text}\n\n${PARTIAL_REPLY_NOTE}`
                  : text,
              };
            }),
            summary: thread.historyCompactionSummary,
            historyCompactedUpToSeq: thread.historyCompactedUpToSeq,
          },
          nonOwnerChatRun,
          run.sourceMessageId,
        );
        const compactedHistory = selectCompactedHistory({
          messages: threadContext.messages,
          summary: threadContext.summary,
          historyCompactedUpToSeq: threadContext.historyCompactedUpToSeq,
        });
        let history = compactedHistory.history.map(({ id, role, content, createdAt, speaker }) => ({
          id,
          createdAt,
          role,
          content,
          ...(speaker ? { speaker } : {}),
        }));
        const historyMessages = messages
          .filter((message) => message.steeringMessages.length === 0)
          .map((message) => ({
            id: message.id,
            role: message.role,
            runId: message.runId,
            blocks: message.blocks as MessageBlock[],
          }));
        const currentTurnMessage = userTurnMessageForRun(
          run.trigger,
          runId,
          historyMessages,
          run.sourceMessageId,
        );
        const turnBlocks = currentTurnMessage?.blocks;
        // A run owns its source message and steering bound to it, including waiting-input
        // replies. message.runId alone is display linkage: a send during background work
        // points at that run but waits for its continuation. Read independently of history.
        const currentRunImageMessages = await deps.prisma.message.findMany({
          where: {
            threadId: thread.id,
            OR: [
              ...(run.sourceMessageId ? [{ id: run.sourceMessageId }] : []),
              { steeringMessages: { some: { runId, botId: run.botId } } },
            ],
            role: "user",
            blocks: { array_contains: [{ kind: "image" }] },
          },
          select: { id: true, blocks: true },
          orderBy: { seq: "asc" },
        });
        // The content extension decrypts imageHandling after filtering on plain kind.
        const confirmedRunImages = currentRunImageMessages.flatMap((message) =>
          (message.blocks as MessageBlock[]).filter(
            (block) => block.kind === "image" && block.imageHandling === "confirm",
          ),
        );
        const currentRunRequiresImageInput = confirmedRunImages.length > 0;
        // The send decided whether the message named this member; one it named nobody for
        // reached every member, and each may end its turn without a reply.
        const groupReplyOptional =
          Boolean(thread.groupId) && run.trigger === "user" && run.groupReplyOptional;
        // A clean-room reviewer reads only the document it was handed: no durable memory, no
        // scratchpad, no ticket board, and no semantic recall of earlier work.
        const freshContext = run.freshContext === true;
        const allowSilentPeerMessage = botMessageAllowsSilence(
          peerMessage?.intent,
          peerMessage?.repliesToRequest,
        );
        const allowSilentEmptyRun =
          allowSilentPeerMessage || messagingChannelRun || runAllowsSilentEmpty(run.trigger);
        const emptyResponseText = peerMessage
          ? peerMessage.intent === "result" ||
            peerMessage.intent === "status" ||
            peerMessage.intent === "question" ||
            peerMessage.repliesToRequest
            ? `Update from ${peerMessage.fromBotName}: ${peerMessage.text}`
            : DELEGATED_EMPTY_NOTICE
          : undefined;
        const recallPromise =
          !freshContext &&
          threadContext.includeSemanticRecall &&
          semanticMemory &&
          memoryScope &&
          thread.historyCompactedUpToSeq != null
            ? semanticMemory.recall(
                {
                  query: task.prompt,
                  scope: memoryScope,
                  botId: bot.id,
                  historyGeneration: thread.historyCompactionGeneration,
                  limit: MAX_RECALLED_MEMORIES,
                },
                context,
              )
            : Promise.resolve(null);
        const [
          discovered,
          currentTurnImages,
          memoryLoad,
          scratchpadContext,
          ticketContext,
          recalled,
        ] = await Promise.all([
          discoveredPromise,
          loadCurrentTurnImages(deps, turnBlocks, context),
          nonOwnerChatRun || freshContext
            ? Promise.resolve({ text: "", tainted: false })
            : loadAgentMemoryContextWithTaint(deps.memory, bot.id, context, {
                today: latestEndedDate(deps.now?.() ?? new Date()),
              }),
          nonOwnerChatRun || freshContext
            ? Promise.resolve("")
            : loadAgentScratchpadContext(deps, {
                spaceId: run.spaceId,
                botId: bot.id,
              }),
          nonOwnerChatRun || freshContext || !deps.ticketBoardEnabled
            ? Promise.resolve(undefined)
            : loadAgentTicketContext(deps, {
                spaceId: run.spaceId,
                text: task.prompt,
              }),
          recallPromise,
        ]);
        const memoryContext = memoryLoad.text;
        // Memory this run reads back was saved by an earlier run that had already taken in outside
        // content, so this run starts tainted: nothing a planted note asks for runs unattended. The
        // owner's own edit writes a clean revision and clears it.
        const memoryTainted = memoryLoad.tainted;
        const semanticMemoryEnabled = Boolean(semanticMemory) && !nonOwnerChatRun;
        let recalledMemory = "";
        if (recalled) {
          if (recalled.ok && recalled.value.length > 0) {
            recalledMemory = formatRecalledMemory(recalled.value);
          } else if (!recalled.ok) {
            getLogger().error("semantic memory recall failed", recalled.error);
          }
        }
        if (!compactedHistory.usedLocalSummary) {
          history = history.slice(
            -historyWindowSize({
              semanticMemoryEnabled: semanticMemoryEnabled && !thread.historyCompactionSummary,
              compacted: thread.historyCompactedUpToSeq != null,
            }),
          );
        }
        const runDeployment = deps.deploymentModelConfigured ? resolveDeploymentModel() : null;
        const runtimeFallback = runtimeFallbackModel(deps.runtime);
        const pinError =
          !pinnedComputerModels &&
          run.modelPinned &&
          !(
            (await modelCreditBillingEnabled(deps)) &&
            modelChoice.modelProvider === runDeployment?.provider
          )
            ? pinnedModelCredentialError(modelChoice, overrideCredential)
            : undefined;
        const selected = pinnedComputerModels
          ? {
              provider: pinnedComputerModels.main.provider,
              id: pinnedComputerModels.main.id,
              thinkingLevel: pinnedComputerModels.main.thinkingLevel,
              credential: null,
            }
          : selectConfiguredModel({
              override: modelChoice,
              overrideCredential,
              main,
              hostedProvider: (await modelCreditBillingEnabled(deps))
                ? resolveDeploymentModel().provider
                : undefined,
              defaults: { settings, deployment: runDeployment },
            });
        const selectedProvider = selected.provider ?? runtimeFallback?.provider;
        const selectedModelId = selected.id ?? runtimeFallback?.id;
        // A missing or refused connection of the user's own fails every scheduled run alike.
        const failRunBeforeModel = async (message: string, accountFailure = false) => {
          const failed = await failRunBeforeTurn(
            deps,
            run,
            bot.name,
            { attemptId: attempt.id, workerId, fence },
            message,
          );
          if (failed && accountFailure && run.trigger === "routine" && run.routineId) {
            await backOffRoutineAfterAccountError(deps, {
              routineId: run.routineId,
              userId: run.userId,
            });
          }
        };
        if (pinnedComputerFailure) {
          await failRunBeforeModel(pinnedComputerFailure, true);
          return;
        }
        if (pinError) {
          await failRunBeforeModel(pinError, pinError === PINNED_PROVIDER_NOT_CONNECTED);
          return;
        }
        if (
          !pinnedComputerModels &&
          run.modelPinned &&
          (selected.provider !== modelChoice.modelProvider || selected.id !== modelChoice.modelId)
        ) {
          await failRunBeforeModel(PINNED_PROVIDER_NOT_CONNECTED, true);
          return;
        }
        const scripted = deps.runtime.describe().capabilities.scripted;
        const registerRunSecrets = (values: string[]) => runSecrets.push(...values);
        const backups = runModelBackups(
          deps,
          run,
          { settings, deployment: runDeployment },
          scripted,
          registerRunSecrets,
        );
        const started = await startRunModel(
          deps,
          run,
          {
            provider: selectedProvider,
            id: selectedModelId,
            credential: selected.credential,
            thinkingLevel: selected.thinkingLevel,
          },
          pinnedComputerModels?.main,
          backups,
          registerRunSecrets,
        );
        if (started.failure) {
          await failRunBeforeModel(started.failure.message, started.failure.accountFailure);
          return;
        }
        const {
          provider: runModelProvider,
          id: runModelId,
          credential,
          thinkingLevel,
          resolved,
        } = started.start;
        runSecrets.push(...resolved.redact);
        // A pin stays as it was created. Unpinned runs still record the model they
        // used; modelPinned is what keeps that record from becoming the next choice.
        if (!run.modelPinned) {
          await deps.prisma.run.updateMany({
            where: { id: runId, status: "running", leaseOwner: workerId, leaseFence: fence },
            data: { modelProvider: runModelProvider, modelId: runModelId },
          });
        }

        if (!bot.computer) throw new Error("Bot has no computer");
        const storedComputer = bot.computer;
        const computerMode = parseComputerMode(storedComputer.scope);
        const artifacts = deps.artifacts;
        const recentFilesInput = {
          context,
          computerMode,
          skipMessageId: currentTurnMessage?.id,
          maxTurns: RECENT_TURN_IMAGE_TURNS,
        };
        // Files from earlier messages that history tools surfaced this run.
        const earlierFiles = createEarlierFileQueue();
        const runComputer = lazyRunComputer(
          async () => {
            getLogger().info("computer.requested");
            const computer = await provisionComputer(deps, storedComputer.id, context, "bot");
            earlierFiles.computerStarted();
            computerUse.screenRelease = { computer, context, keepWarm: false };
            recordComputerDisk(deps, storedComputer.id, computer, context);
            scheduleComputerSleep(deps.jobs, storedComputer.id);
            // Earlier attachments wait for the computer's first use; every start copies them
            // again, so they need no checkpoint, and each copy logs and skips its own failure.
            if (artifacts) {
              await materializeRecentThreadFiles({ ...deps, artifacts }, history, historyMessages, {
                ...recentFilesInput,
                computer: async () => computer,
              });
            }
            return computer;
          },
          () => runAbortController?.abort(),
        );
        const computerKind =
          (await deps.sandbox.provisionKind?.(storedComputer.homeKey)) ?? storedComputer.kind;
        const workspaceCheckpoint = createRunWorkspaceCheckpoint(
          async () => {
            if (!runComputer.ready) return;
            await checkpointRunComputerWorkspace(deps, storedComputer, runComputer.ready, context);
          },
          { id: storedComputer.id, kind: computerKind },
          context.signal,
        );
        const pendingTurnFiles: MessageBlock[][] = [turnBlocks ?? []];
        let copyingTurnFiles = Promise.resolve();
        // Serialize copies before each tool, including attachments received while a boot is in flight.
        const getRunComputer = async (reason: "tool" | "takeover" | "script", tool?: string) => {
          if (computerUse.reason === "none") {
            computerUse.reason = reason;
            computerUse.tool = tool && BUILTIN_AGENT_TOOL_NAMES.has(tool) ? tool : undefined;
          }
          return getLogger().withContext(
            {
              reason: computerUse.reason,
              tool: computerUse.tool,
              trigger: run.trigger,
              "run.id": runId,
              "computer.id": storedComputer.id,
            },
            async () => {
              const computer = await runComputer.get();
              copyingTurnFiles = copyingTurnFiles
                .catch(() => undefined)
                .then(async () => {
                  while (artifacts && pendingTurnFiles.length) {
                    const files = await materializeCurrentTurnFiles(
                      { ...deps, artifacts },
                      pendingTurnFiles[0],
                      {
                        context,
                        computer: async () => computer,
                        computerMode,
                        markWorkspaceDirty: workspaceCheckpoint.markDirty,
                      },
                    );
                    workspaceCheckpoint.markFiles(files);
                    pendingTurnFiles.shift();
                  }
                  const earlier = earlierFiles.take();
                  if (artifacts && earlier.length) {
                    earlierFiles.copiedTo(
                      earlier,
                      // Saved with the run's checkpoint, so a resumed attempt still has them.
                      await materializeEarlierFiles({ ...deps, artifacts }, earlier, {
                        context,
                        computer: async () => computer,
                        computerMode,
                        markWorkspaceDirty: workspaceCheckpoint.markDirty,
                      }),
                    );
                  }
                });
              await copyingTurnFiles;
              return computer;
            },
          );
        };
        let currentTurnFiles: Awaited<ReturnType<typeof listCurrentTurnFiles>> = [];
        let recentThreadFiles: Awaited<ReturnType<typeof listRecentThreadFiles>> = [];
        try {
          if (artifacts) {
            currentTurnFiles = await listCurrentTurnFiles(deps, turnBlocks, context);
            recentThreadFiles = await listRecentThreadFiles(
              deps,
              history,
              historyMessages,
              recentFilesInput,
            );
          }
        } catch (error) {
          await workspaceCheckpoint.flush().catch(() => undefined);
          throw error;
        }
        const attachedFilesPrompt = [
          currentTurnFilesInstruction(currentTurnFiles),
          recentThreadFilesInstruction(recentThreadFiles),
        ]
          .filter(Boolean)
          .join("\n\n");
        const graphical =
          computerKind !== "desktop" && deps.sandbox.describe().capabilities.graphical;
        // Gate on the pair written to the run row above; re-deriving it would drop the
        // deployment fallback and gate a vision-capable default as text-only.
        const modelSeesImages = modelAcceptsImageInput(
          runModelProvider,
          runModelId,
          resolved.acceptsImages,
        );

        const groupContext = thread.groupId
          ? await loadGroupContext(
              deps.prisma,
              thread.groupId,
              { id: bot.id, name: bot.name },
              Boolean(people),
            )
          : undefined;
        const hasMessagingIdentity = deps.messaging
          ? await deps.messaging.hasIdentity(bot.id)
          : false;
        const paymentWallet = deps.paymentWallet;
        const paymentWalletEnabled = paymentWallet
          ? await paymentWalletConnected(
              { prisma: deps.prisma, secretStore: deps.secretStore, paymentWallet },
              run.userId,
            )
          : false;
        const messagingContext =
          [
            hasMessagingIdentity ? messagingDmSurfaceNote() : null,
            messagingChannelRun
              ? messagingChannelPrivacyBlock()
              : nonOwnerChatRun
                ? nonOwnerChatPrivacyBlock()
                : null,
          ]
            .filter(Boolean)
            .join("\n\n") || undefined;
        if (heldForTakeover) {
          const held = await deps.prisma.run.findUnique({
            where: { id: runId },
            select: { status: true, checkpoint: true },
          });
          if (held) {
            ({ resumeCheckpoint, heldForTakeover, takeoverResume } = refreshTakeoverContinuePlan(
              { resumeCheckpoint, heldForTakeover, takeoverResume },
              held,
            ));
          }
        }
        const mainRunModel: AgentRunRequest["model"] = pinnedComputerModels?.main ?? {
          provider: runModelProvider,
          id: runModelId,
          ...(credential ? { connectionId: credential.id } : {}),
          ...resolvedModelRunFields(resolved, thinkingLevel),
        };
        // Saved identities win on resume, including when the setting was cleared meanwhile.
        const computerModel =
          pinnedComputerModels?.computer ??
          // A paused turn resumes with the models it started with, even one saved before this setting.
          (scripted || storedTurnCheckpoint || !graphical
            ? undefined
            : await resolveComputerRunModel(
                {
                  prisma: deps.prisma,
                  resolve: resolveCheckpointModel,
                  connectionFor: async (provider, modelId) =>
                    (
                      await findConnectedModelCredential(
                        deps.prisma,
                        deps.secretStore,
                        run,
                        provider,
                        modelId,
                      )
                    )?.id,
                },
                { userId: run.userId, spaceId: run.spaceId },
                mainRunModel,
              ));
        const sourceMessage =
          (run.trigger === "user" || run.trigger === "follow_up") && run.sourceMessageId
            ? await deps.prisma.message.findUnique({
                where: { id: run.sourceMessageId },
                select: { clientNonce: true, role: true, blocks: true, threadId: true },
              })
            : null;
        // Calls carry no schema flag: the sending client encodes them in the clientNonce.
        const sourceClientNonce = sourceMessage?.clientNonce ?? null;
        // A follow-up can be queued by a bot (group handoffs); only the user's own counts.
        const ownerStartedRun = isOwnerStartedRun(run.trigger, sourceMessage?.role === "user");
        // A hang-up run has no source message: its own nonce carries the call it closes.
        const callEndRun = run.trigger === "call_end";
        const callClientNonceForRun = callEndRun ? run.clientNonce : sourceClientNonce;
        const voiceCall = callEndRun || isCallClientNonce(sourceClientNonce);
        const acceptsImages =
          deps.runtime.describe().capabilities.scripted ||
          modelSeesImages ||
          Boolean(computerModel || checkpointModelResolver);
        const graphicalToolsAllowed = graphical && acceptsImages && !heldForTakeover;
        const pageBrowserAllowed =
          graphical && browser.describe().capabilities.page && !heldForTakeover;
        const disabledBuiltinTools = disabledBuiltinToolSet(bot.disabledBuiltinTools);
        const replyMode = runReplyMode(run.trigger, bot.replyMode, disabledBuiltinTools);
        const emailName = deps.inboundEmailDomain
          ? await deps.prisma.botEmailAddress.findUnique({
              where: { botId: bot.id },
              select: { name: true },
            })
          : null;
        const botEmail = emailName ? `${emailName.name}@${deps.inboundEmailDomain}` : null;
        // The inbox is the owner's mail: read only in their own runs, never in a group or channel, and
        // never for another bot, which may be answering someone else.
        const emailInbox =
          Boolean(botEmail) &&
          run.userId === bot.userId &&
          run.trigger !== "bot_message" &&
          !thread.groupId &&
          !nonOwnerChatRun;
        const userComputerOwnerId = userComputerOwner({
          trigger: run.trigger,
          sourceRole: sourceMessage?.role,
          messagingChannelRun: nonOwnerChatRun,
          runUserId: run.userId,
          botUserId: bot.userId,
        });
        let userComputer: UserComputerState;
        let userComputerShell = false;
        let userComputerScreen = false;
        if (
          userComputerOwnerId &&
          deps.userDevices &&
          !disabledBuiltinTools.has(USER_COMPUTER_SHELL_TOOL)
        ) {
          const device = await deps.userDevices.connected(userComputerOwnerId).catch(() => null);
          if (device) {
            userComputer = "connected";
            userComputerShell = !device.screenOnly;
            // The macOS and Windows desktops fetch a screen driver; Linux has none yet.
            userComputerScreen = device.platform === "darwin" || device.platform === "win32";
          } else userComputer = "offline";
        }
        const builtins = [
          ...selectBuiltinToolsForRun({
            ticketBoardEnabled: deps.ticketBoardEnabled,
            // A call rings the bot's own person, whose chat it is; other members of a shared
            // Space reach it by message for now.
            phoneCallsEnabled: deps.phoneCallsEnabled && run.userId === bot.userId,
            historyRetrievalEnabled: contextStrategy !== "current",
            graphicalToolsAllowed,
            pageBrowserAllowed,
            groupId: thread.groupId,
            trigger: run.trigger,
            semanticMemoryEnabled,
            semanticMemoryForgets: Boolean(semanticMemory?.forget),
            mediaImagesEnabled: Boolean(deps.artifacts && mediaGeneration?.capabilities.images),
            mediaVideoEnabled: Boolean(deps.artifacts && mediaGeneration?.capabilities.video),
            paidServicesEnabled: Boolean(paidServices),
            decisionsEnabled: Boolean(decisions),
            hostRestartEnabled: Boolean(hostRestart),
            documentsEnabled: Boolean(documents),
            cloudAgentEnabled: cloudAgentsEnabled(cloudAgent, run.spaceId),
            paymentWalletEnabled,
            messagingChannelRun: nonOwnerChatRun,
            voiceCall,
            // Every member already got a message that names nobody, so a handoff only repeats it.
            disabledBuiltinTools: groupReplyOptional
              ? [...(bot.disabledBuiltinTools ?? []), "handoff_to_bot"]
              : bot.disabledBuiltinTools,
            fleetManagement: bot.fleetManagement,
            followUpFromUser: sourceMessage?.role === "user",
            userComputer: userComputerShell,
            userComputerScreen,
            emailInbox,
            emailClaimable:
              Boolean(deps.inboundEmailDomain) && !emailName && run.userId === bot.userId,
            emailSend: Boolean(deps.email),
            freshContext,
          }),
          // Cross-owner agent connections only exist for chat-linked bots. The chat link is its
          // creator's, and a connected agent's messages run as them, so only their runs may
          // open, approve or use one.
          ...(run.userId === bot.userId &&
          offersAgentConnectionTools({
            hasMessagingIdentity,
            crossSpaceCommunication: bot.crossSpaceCommunication === true,
            trigger: run.trigger,
          })
            ? agentConnectionTools.filter((tool) => !disabledBuiltinTools.has(tool.name))
            : []),
        ];
        const strategicBuiltins = filterStrategicInitiativeTools(builtins, {
          trigger: run.trigger,
          clientNonce: run.clientNonce,
        });
        const exposedConnectorTools = discovered.filter(
          (tool) => !builtinAgentTools.some((builtin) => builtin.name === tool.name),
        );
        const strategicConnectorTools = filterStrategicInitiativeTools(exposedConnectorTools, {
          trigger: run.trigger,
          clientNonce: run.clientNonce,
        });
        const connectorTools = new Map(
          strategicConnectorTools.map((tool) => [tool.name, tool] as const),
        );
        const trustLoaders = createRunTrustLoaders(deps, {
          run,
          runId,
          botId: bot.id,
          taskPrompt: task.prompt,
          ownerStartedRun,
          messagingChannelRun: nonOwnerChatRun,
          sourceMessage,
          ownerChatMessageBlocks: nonOwnerChatRun ? undefined : messagingSource?.blocks,
          connectedPlugins,
        });
        // Outbound destinations this run may reach without asking. See outboundSiteGate and
        // connectorReadRequiresApproval; approvals from earlier attempts are read back from effects.
        const searchResultUrls = new Set<string>();
        const initiallyTainted =
          !ownerStartedRun ||
          Boolean(turnCheckpoint) ||
          Boolean(checkpointLoadError) ||
          memoryTainted;
        // The creation intro only asks what the bot is for (see selectBuiltinToolsForRun),
        // so it gets no connector tools either.
        const tools =
          run.trigger === "created"
            ? strategicBuiltins
            : [...strategicBuiltins, ...strategicConnectorTools];
        const taskCatalogInstruction = tools.some((tool) => tool.name === "task_catalog")
          ? TASK_CATALOG_GUIDANCE
          : undefined;
        const approvedEffects = await deps.prisma.externalEffect.findMany({
          where: { runId, status: "approved" },
          orderBy: APPROVED_EFFECT_REPLAY_ORDER,
          select: { kind: true, request: true, idempotencyKey: true },
        });
        const approvedEffectReplays = createApprovedEffectReplayQueue(approvedEffects);
        const baseComputerInstruction = persistentComputerInstruction({
          heldForTakeover,
          graphicalToolsAllowed,
          graphical,
          disabled: disabledBuiltinTools,
        });
        const dockerToolInstruction = dockerComputerToolInstruction(
          computerKind,
          disabledBuiltinTools,
          new Set(tools.map((tool) => tool.name)),
        );
        const hostEnvironment =
          computerKind && usesNativeShell(computerKind)
            ? await deps.sandbox
                .environment?.(
                  {
                    id: storedComputer.providerRef ?? storedComputer.id,
                    botId: storedComputer.homeKey,
                    kind: computerKind as ComputerRef["kind"],
                    providerRef: storedComputer.providerRef ?? "",
                  },
                  {
                    ...context,
                    signal: AbortSignal.any([context.signal, AbortSignal.timeout(2000)]),
                  },
                )
                .catch(() => undefined)
            : undefined;
        const hostShell = hostEnvironment
          ? `Home: ${JSON.stringify(hostEnvironment.home)}. Shell: ${JSON.stringify(hostEnvironment.shell)}. The shell tool executes commands with that shell. Use its native syntax, paths and installed tools; do not assume Linux or bash.`
          : undefined;
        const hostInstruction = !hostEnvironment
          ? undefined
          : computerKind === "wuying"
            ? `Commands run on a Windows cloud computer. ${hostShell} Files outside the bot workspace can be accessed through commands. The screen shows the Windows desktop; use the graphical tools for apps without a command line.`
            : `Commands run on the user's ${hostEnvironment.platform} computer with their account permissions. ${hostShell} Local files outside the bot workspace can be accessed through commands. App launching is available through OS commands; graphical screen control is unavailable.`;
        const computerInstruction = [
          "Use the computer only when the task needs files, commands, a browser, or an installed application. Answer directly from the conversation when sufficient; use connected tools for app data. A website with no connected app is still yours to use in the computer's browser, now and in scheduled routines, so a missing connection alone is never a reason to decline. Do not inspect the computer just to prepare for an unrelated task. If what you are about to buy, send or submit differs from what the user confirmed, such as a changed item or total, show the difference and confirm again first.",
          hostInstruction
            ? `${baseComputerInstruction} ${hostInstruction}`
            : dockerToolInstruction
              ? `${baseComputerInstruction} ${dockerToolInstruction}`
              : baseComputerInstruction,
          diskNoteInstruction(storedComputer),
        ]
          .filter(Boolean)
          .join(" ");
        const workspaceInstruction =
          computerMode === "team"
            ? teamWorkspaceInstruction(bot.id)
            : "This entire computer workspace is your private home. Relative file paths and shell working directories start at its root.";

        const reply = await createReplyState(deps, run, runSecrets);
        const script = scripted ? inferScript(task.prompt, takeoverResume?.checkpoint) : undefined;
        const state: RunState = {
          lease,
          computerUse,
          runningHelpers,
          reply,
          approval: { pausePending: false, request: undefined },
          effects: {
            counts: new Map(),
            occurrences: [],
            restoredPending: undefined,
            consumedIds: new Set(),
            pendingTurnCheckpoints: new Map(),
            storedTurnCheckpoint,
          },
          screen: { lastFrameId: undefined, unchangedVisualStreak: { count: 0 } },
          toolCallStreak: { key: undefined, count: 0 },
          toolCallWindow: [],
          overLimitActionCalls: 0,
          toolResults: new Map(),
          tainted: initiallyTainted,
          ownerSettingsRefused: false,
          // A resumed turn replaces this with the baseline its saved prompt was built from.
          ownInstructionsBaseline: bot.instructions ?? "",
          earlierAttempt: undefined,
          threadOutsideContent: undefined,
          walletHosts: new Set(),
          handedOff: false,
          terminalCheckpointComplete: false,
        };
        const { effects } = state;
        /** Fleet tools take every scope from the run, never from arguments. */
        const fleetRun: FleetRun = {
          spaceId: run.spaceId,
          userId: run.userId,
          botId: bot.id,
          groupId: thread.groupId ?? null,
          threadId: thread.id,
          runId,
        };

        const ctx: RunContext = {
          deps,
          providers: {
            web: runWeb,
            mediaGeneration,
            paidServices,
            decisions,
            documents,
            browser,
            cloudAgent,
            hostRestart,
          },
          run,
          runId,
          workerId,
          fence,
          attempt,
          bot,
          thread,
          task,
          context,
          abortController: runAbortController,
          runtimeAbortController: new AbortController(),
          fleetRun,
          secrets: runSecrets,
          source: {
            ownerStartedRun,
            messagingChannelRun: nonOwnerChatRun,
            channelId,
            historySearchBeforeSeq,
            myChatsAllowed: historyMyChatsAllowed(
              run,
              sourceMessage,
              nonOwnerChatRun ||
                Boolean(
                  channelId ||
                    thread.externalConversationId ||
                    messagingChannelId(sourceMessage?.blocks as MessageBlock[] | undefined),
                ),
            ),
            voiceCall,
            callEndRun,
            callClientNonce: callClientNonceForRun,
            peerMessage,
            userComputerOwner: userComputerOwnerId,
          },
          computer: {
            stored: storedComputer,
            kind: computerKind,
            mode: computerMode,
            lease: computerLease,
            lazy: runComputer,
            get: getRunComputer,
            copyEarlierFiles: earlierFiles.add,
            checkpoint: workspaceCheckpoint,
            hostEnvironment,
            graphical,
            graphicalToolsAllowed,
            pageBrowserAllowed,
            acceptsImages,
            heldForTakeover,
          },
          tools: {
            offered: tools,
            builtins: strategicBuiltins,
            connector: connectorTools,
            disabled: disabledBuiltinTools,
            connectedPlugins,
            approvedReplays: approvedEffectReplays,
          },
          trust: { ...trustLoaders, searchResultUrls },
          memory: { semantic: semanticMemory, scope: memoryScope },
          scripted,
          script,
          allowSilentEmptyRun,
          groupReplyOptional,
          emptyResponseText,
          replyMode,
          state,
          settleRunningHelpers: settleHelpers,
          stopHeartbeatAfterCompletion,
        };
        const pluginLine =
          connectedPlugins.length > 0
            ? `Connected plugins: ${connectedPlugins.map((row) => `${row.displayName} (${row.connectorId}:${row.provider})`).join(", ")}. Prefer those plugin tools over the computer browser or web search when reading app data (repos, releases, mail, calendar, and similar).`
            : "No plugins are connected yet.";
        const runSavedSkills = nonOwnerChatRun ? [] : savedSkills;
        const runAgentSkills = nonOwnerChatRun ? builtinAgentSkillRecords() : agentSkills;
        const taughtSkillIndex = runSavedSkills.slice(0, 20);
        const taughtSkillsLine =
          taughtSkillIndex.length > 0
            ? `Saved taught skills:\n${taughtSkillIndex
                .map((skill) => {
                  const playbook = parsePlaybook(skill.playbook);
                  const name = skill.name || skill.goal.slice(0, 80);
                  return `- ${name}: ${playbook.whenToUse || skill.goal}`;
                })
                .join(
                  "\n",
                )}\nWhen the user asks to run a taught skill by name, follow that skill's playbook exactly. The full playbook is included in the user task when they invoke it.`
            : undefined;
        const agentSkillsLine = formatSkillsCatalogInstruction(runAgentSkills);
        const missingImagesInstruction = missingTurnImagesInstruction(
          turnBlocks,
          currentTurnImages,
        );
        const taskPrompt = expandSkillReferencesInPrompt(
          [task.prompt, attachedFilesPrompt, missingImagesInstruction].filter(Boolean).join("\n\n"),
          runAgentSkills,
        );
        const invokedSkill = runSavedSkills.find(
          (skill) =>
            // Taught skills are the space's. Only a person's own message may pull in one someone
            // else taught; any other run follows only those its own person taught.
            (ownerStartedRun || skill.userId === run.userId) &&
            promptInvokesSkill(taskPrompt, skill.name || skill.goal),
        );
        const basePrompt = invokedSkill
          ? `${formatSkillRunPrompt(
              invokedSkill.name || invokedSkill.goal.slice(0, 80),
              parsePlaybook(invokedSkill.playbook),
            )}\n\n${taskPrompt}`
          : taskPrompt;
        if (turnCheckpoint) {
          turnCheckpoint = restoreTurnCheckpointEffects(
            ctx,
            turnCheckpoint,
            {
              provider: runModelProvider,
              id: runModelId,
            },
            savedComputerMode?.mode,
          );
          if (checkpointModelResolver && !turnCheckpoint)
            throw new Error("Pinned computer mode checkpoint cannot be restored");
        }
        const approvalContinuation = turnCheckpoint
          ? undefined
          : buildApprovalContinuation(
              approvedEffects,
              (request) => redactSecrets(JSON.stringify(request), runSecrets),
              { exposedToolNames: new Set(partitionTools(tools).listed.map((tool) => tool.name)) },
            );
        const replyContext = await loadReplyContext(deps.prisma, thread.id, run.sourceMessageId);
        let userTimeZone: string | null | undefined;
        try {
          userTimeZone = (
            await deps.prisma.user.findUnique({
              where: { id: run.userId },
              select: { timezone: true },
            })
          )?.timezone;
        } catch {
          // Timezone is optional context; a lookup failure must not prevent a run.
        }
        let lateRoutineNote: string | undefined;
        let lastRoutineNote: string | undefined;
        const lateSince = current.lateSince ?? firstLateSince;
        if (run.trigger === "routine" && run.routineId) {
          try {
            const routine = await deps.prisma.routine.findUnique({
              where: { id: run.routineId },
              select: {
                timezone: true,
                crons: true,
                watch: true,
                endsAt: true,
                active: true,
                nextRunAt: true,
              },
            });
            if (routine) {
              if (routineEnded(routine)) lastRoutineNote = lastRoutineRunInstruction();
              if (lateSince)
                lateRoutineNote = lateRoutineRunInstruction(
                  lateSince,
                  executionStartedAt,
                  routine.timezone,
                );
            }
          } catch {
            // Routine context is optional; a lookup failure must not prevent a run.
          }
        }
        const sharedSpaceNote = people
          ? await loadSharedSpaceNote(deps.prisma, run.spaceId, run.userId)
          : undefined;
        const prompt = [
          replyContext,
          run.trigger === "reaction" && replyContext ? undefined : basePrompt,
          takeoverResume?.promptNote,
          approvalContinuation,
          // A hang-up turn is read, not heard: no spoken-reply constraint.
          voiceCall && !callEndRun ? voiceCallInstruction(disabledBuiltinTools) : undefined,
          // Per-turn, not in the system prompt: the timestamp changes every call and would break the cacheable prefix.
          formatCurrentTimeInstruction(
            deps.now?.() ?? new Date(),
            userTimeZone,
            previousMessageAt(history, currentTurnMessage?.id),
          ),
          // Recalled memory is also per-turn: it is recomputed against each new message,
          // so at the head of history it would change the first history message on every
          // turn and break the cacheable prefix behind it. It rides here instead, beside
          // the timestamp; only the compacted summary, which changes on compaction alone,
          // stays at the head of history.
          recalledMemory ? redactSecrets(recalledMemory, runSecrets) : undefined,
          lastRoutineNote,
          lateRoutineNote,
          sharedSpaceNote,
        ]
          .filter(Boolean)
          .join("\n\n");
        const historicalContext: AgentRunRequest["history"] = [];
        if (compactedHistory.usedLocalSummary && compactedHistory.summary) {
          historicalContext.push({
            role: "user",
            content: redactSecrets(
              formatCompactedSummary(compactedHistory.summary, thread.historyCompactedUpToSeq!),
              runSecrets,
            ),
          });
        }
        const modelImageBudget =
          resolved.maxImagesPerPrompt === undefined
            ? undefined
            : Math.max(0, resolved.maxImagesPerPrompt - (currentTurnImages?.length ?? 0));
        // A text-only model keeps the [image:] marker. Putting image parts in
        // history makes the provider reject a follow-up that used to be text.
        const historyWithImages = modelSeesImages
          ? await withRecentTurnImages(deps, history, historyMessages, context, {
              skipMessageId: currentTurnMessage?.id,
              maxImages: modelImageBudget,
            })
          : history;
        const runtimeHistory = [...historicalContext, ...historyWithImages];
        // Without a roster a bot only knows the bots it spawned itself.
        const [teammates, groupDirectory] = await Promise.all([
          thread.groupId
            ? []
            : deps.prisma.bot.findMany({
                where: {
                  spaceId: run.spaceId,
                  archivedAt: null,
                  id: { not: bot.id },
                  threads: { some: { isPrimary: true } },
                },
                select: { id: true, name: true, description: true },
                orderBy: { createdAt: "asc" },
                take: BOT_DIRECTORY_LIMIT,
              }),
          !thread.groupId ? loadBotGroupDirectory(deps.prisma, run) : undefined,
        ]);
        const botDirectory =
          [renderBotDirectory(teammates), groupDirectory].filter(Boolean).join("\n\n") || undefined;

        if (heldForTakeover) {
          const releasedCheckpoint = takeoverCheckpointOf(
            (
              await deps.prisma.run.findUnique({
                where: { id: runId },
                select: { checkpoint: true },
              })
            )?.checkpoint,
          );
          if (releasedCheckpoint) {
            await requeueComputerRun(deps, runId, workerId, fence, releasedCheckpoint, false);
            return;
          }
        }

        // Stop during setup must not still open the model. A reclaimed lease can
        // leave status "running" under a new owner, and the stream loop only
        // notices cancellation after the provider request has started.
        const beforeModel = await deps.prisma.run.findUnique({
          where: { id: runId },
          select: { status: true, leaseOwner: true, leaseFence: true },
        });
        if (
          !mayOpenModelStream(
            beforeModel,
            workerId,
            fence,
            !lease.valid || Boolean(runAbortController?.signal.aborted),
          )
        ) {
          return;
        }

        const verbatimMcpServers = await verbatimMcpServersForRun(deps.prisma, {
          botId: bot.id,
          spaceId: run.spaceId,
          userId: run.userId,
        });
        const liveCreds: StoredServiceCredentials =
          typeof deps.prisma?.deploymentSettings?.findUnique === "function" && deps.secretStore
            ? await loadServiceCredentials(deps.prisma, deps.secretStore).catch(() => ({}))
            : {};
        if (liveCreds.maxToolCallsPerTurn !== undefined) {
          process.env.MAX_TOOL_CALLS_PER_TURN = String(liveCreds.maxToolCallsPerTurn);
        }
        const autoFailoverEnabled = liveCreds.autoFailoverEnabled !== false;
        const codeModeSetting = liveCreds.codeMode ?? DEFAULT_CODE_MODE;
        autoStopBrowserEnabled = liveCreds.autoStopBrowserEnabled !== false;

        // The running model is not its own backup, unless another account serves it.
        const fallbackModels = autoFailoverEnabled
          ? (await backups.load()).filter(
              (candidate) =>
                !backups.unavailable.has(candidate) &&
                (candidate.provider !== runModelProvider ||
                  candidate.modelId !== runModelId ||
                  (candidate.credentialId !== undefined &&
                    candidate.credentialId !== mainRunModel.connectionId)),
            )
          : [];
        // The running connection's other pooled keys/accounts are the first
        // backups: the same model on the next key, ahead of every configured
        // backup model. The entry serving the run is the model itself, so it
        // is not repeated. Best-effort: resolution still rotates on its own.
        type FallbackCandidate = {
          provider: string;
          modelId: string;
          credentialId?: string | undefined;
          keyId?: string | undefined;
          thinkingLevel?: AgentRunRequest["model"]["thinkingLevel"];
        };
        const poolFallbackModels: FallbackCandidate[] = [];
        if (
          autoFailoverEnabled &&
          credential &&
          mainRunModel.keyId &&
          mainRunModel.connectionId === credential.id
        ) {
          try {
            const entries = await listModelCredentialKeys(deps.prisma, {
              userId: run.userId,
              credentialId: credential.id,
            });
            for (const entry of orderModelCredentialKeysForUse(entries, credential.secretId)) {
              if (entry.id === mainRunModel.keyId) continue;
              poolFallbackModels.push({
                provider: mainRunModel.provider,
                modelId: mainRunModel.id,
                credentialId: credential.id,
                keyId: entry.id,
                thinkingLevel: mainRunModel.thinkingLevel,
              });
            }
          } catch {
            poolFallbackModels.length = 0;
          }
        }
        // Automatically append the user's other connected model credentials as fallbacks
        // (preferring different providers first so a single exhausted credit pool does not
        // kill the run). Checks both userModelCredential and userModelPreference so
        // connections without an explicit per-connection model override still participate.
        const connectedFallbackModels: FallbackCandidate[] = [];
        if (!scripted && autoFailoverEnabled) {
          try {
            const [otherCredentials, otherPrefs] = await Promise.all([
              deps.prisma.userModelCredential?.findMany?.({
                where: { userId: run.userId },
                select: {
                  id: true,
                  provider: true,
                  secretId: true,
                },
                orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
                take: 12,
              }) ?? Promise.resolve([]),
              deps.prisma.userModelPreference?.findMany?.({
                where: { userId: run.userId },
                select: {
                  credentialId: true,
                  modelId: true,
                  thinkingLevel: true,
                  credential: { select: { provider: true } },
                },
                orderBy: { updatedAt: "desc" },
                take: 12,
              }) ?? Promise.resolve([]),
            ]);
            const prefByCredentialId = new Map(
              (otherPrefs ?? []).map((pref) => [pref.credentialId, pref]),
            );
            const rawCandidates: FallbackCandidate[] = [];
            const seenCredentialIds = new Set<string>();
            const tryAddCandidate = (candidate: FallbackCandidate) => {
              if (
                (mainRunModel.connectionId &&
                  candidate.credentialId === mainRunModel.connectionId) ||
                (candidate.provider === runModelProvider &&
                  candidate.modelId === runModelId &&
                  (!mainRunModel.connectionId ||
                    candidate.credentialId === mainRunModel.connectionId))
              ) {
                return;
              }
              const dup = (list: readonly FallbackCandidate[]) =>
                list.some(
                  (c) =>
                    c.provider === candidate.provider &&
                    c.modelId === candidate.modelId &&
                    c.credentialId === candidate.credentialId,
                );
              if (dup(poolFallbackModels) || dup(fallbackModels) || dup(rawCandidates)) return;
              rawCandidates.push(candidate);
            };
            for (const cred of otherCredentials ?? []) {
              seenCredentialIds.add(cred.id);
              const pref = prefByCredentialId.get(cred.id);
              let candidateModelId = pref?.modelId?.trim() || null;
              if (!candidateModelId) {
                let secretPlaintext: string | undefined;
                try {
                  const secretRow = await deps.prisma.secret?.findUnique?.({
                    where: { id: cred.secretId },
                    select: { ciphertext: true },
                  });
                  if (secretRow?.ciphertext) {
                    secretPlaintext = await deps.secretStore.load(secretRow.ciphertext, {
                      recordId: cred.secretId,
                    });
                  }
                } catch {
                  secretPlaintext = undefined;
                }
                if (secretPlaintext && cred.provider === "openai-compatible") {
                  try {
                    const parsed = parseModelSecret(secretPlaintext);
                    if (parsed.kind === "openai_compatible") {
                      candidateModelId = parsed.enabledModelIds?.[0]?.trim() || null;
                    }
                  } catch {
                    candidateModelId = null;
                  }
                }
                if (!candidateModelId && cred.provider !== "openai-compatible") {
                  candidateModelId = defaultCatalogModelId(cred.provider, secretPlaintext);
                }
              }
              if (!candidateModelId) continue;
              tryAddCandidate({
                provider: cred.provider,
                modelId: candidateModelId,
                credentialId: cred.id,
                ...(pref?.thinkingLevel
                  ? {
                      thinkingLevel:
                        pref.thinkingLevel as AgentRunRequest["model"]["thinkingLevel"],
                    }
                  : {}),
              });
            }
            // Also include any preference row whose credential was not in the credential slice
            // (e.g. partial mocks in unit tests).
            for (const pref of otherPrefs ?? []) {
              if (seenCredentialIds.has(pref.credentialId)) continue;
              const prefModelId = pref.modelId?.trim();
              const prefProvider = pref.credential?.provider;
              if (!prefModelId || !prefProvider) continue;
              tryAddCandidate({
                provider: prefProvider,
                modelId: prefModelId,
                credentialId: pref.credentialId,
                ...(pref.thinkingLevel
                  ? {
                      thinkingLevel:
                        pref.thinkingLevel as AgentRunRequest["model"]["thinkingLevel"],
                    }
                  : {}),
              });
            }
            // Prefer different providers ahead of same-provider connections so a credit-exhausted
            // provider pool immediately fails over to an independent provider.
            rawCandidates.sort((left, right) => {
              const leftSame = left.provider === runModelProvider ? 1 : 0;
              const rightSame = right.provider === runModelProvider ? 1 : 0;
              return leftSame - rightSame;
            });
            connectedFallbackModels.push(...rawCandidates.slice(0, 5));
          } catch {
            connectedFallbackModels.length = 0;
          }
        }
        const runFallbackModels: FallbackCandidate[] = autoFailoverEnabled
          ? [...poolFallbackModels, ...fallbackModels, ...connectedFallbackModels]
          : [];
        getLogger().info("run.model.fallbacks", {
          runId,
          primaryProvider: runModelProvider,
          primaryModel: runModelId,
          autoFailoverEnabled,
          count: runFallbackModels.length,
          candidates: runFallbackModels.map((c) => `${c.provider}/${c.modelId}`).join(","),
        });
        const fallbackKey = (
          provider: string,
          modelId: string,
          credentialId?: string | null,
          keyId?: string | null,
        ) => JSON.stringify([provider, modelId, credentialId ?? null, keyId ?? null]);
        const fallbackModelKeys = new Set(
          runFallbackModels.map((candidate) =>
            fallbackKey(
              candidate.provider,
              candidate.modelId,
              candidate.credentialId,
              candidate.keyId,
            ),
          ),
        );
        const fallbackModelIds = new Set(
          runFallbackModels.map((candidate) => fallbackKey(candidate.provider, candidate.modelId)),
        );
        // Pool bookkeeping for the resolver below: which entry is serving now.
        let poolKeyTried: string | undefined =
          poolFallbackModels.length > 0 ? mainRunModel.keyId : undefined;
        let poolAdvanceArmed = false;
        // Provider kind and model id only: custom endpoints are identified by kind, never host.
        const activeModel = { "model.provider": runModelProvider, "model.id": runModelId };
        // Shutdown must not finalize the attempt. The finally block queues the run
        // when this worker still owns it.
        const interruptedByShutdown = async () => {
          if (!deps.shutdownSignal?.aborted) return false;
          if (!ctx.state.terminalCheckpointComplete) {
            await ctx.computer.checkpoint.flush().catch(() => undefined);
          }
          return true;
        };

        try {
          if (checkpointLoadError) throw checkpointLoadError;
          const apifyApiKey = liveCreds.apifyApiKey?.trim() || "";
          const monidApiKey =
            liveCreds.monidEnabled === false ? "" : liveCreds.tinyfishApiKey?.trim() || "";
          const ocrTools = !scripted ? buildOpenCodeReviewTools() : [];
          const apifyTools = !scripted && apifyApiKey ? buildApifyTools(liveCreds.apifyActors) : [];
          const monidTools = !scripted && monidApiKey ? buildMonidTools() : [];
          const systemTools = !scripted ? buildSystemResourcesTools() : [];
          const extraTools = [...ocrTools, ...apifyTools, ...monidTools, ...systemTools];
          const allTools = extraTools.length > 0 ? [...tools, ...extraTools] : tools;
          const codeModeBuilt =
            !scripted && codeModeSetting !== "off" && allTools.length > 0
              ? buildCodeModeTool(allTools, codeModeSetting)
              : null;
          const runtimeTools =
            codeModeBuilt && codeModeSetting === "compact" && strategicConnectorTools.length >= 2
              ? [...strategicBuiltins, ...extraTools, codeModeBuilt.tool]
              : codeModeBuilt
                ? [...allTools, codeModeBuilt.tool]
                : allTools;
          const runtimeEvents = deps.runtime.run(
            trackRunPromptVersion(deps.prisma, runId, {
              botId: bot.id,
              verbatimMcpServers,
              threadId: thread.id,
              runId,
              routineId: run.routineId,
              sourceMessageId: run.sourceMessageId,
              onUsage: async (event) => {
                await recordUsage(deps.prisma, event, {
                  spaceId: run.spaceId,
                  botId: bot.id,
                  userId: run.userId,
                  runId,
                  parentRunId: runId,
                  operationId: runId,
                });
              },
              onRunBudgetExceeded: async (crossing) => {
                await recordAuditEvent({
                  action: "run.budget_exceeded",
                  actor: { type: "bot", id: bot.id, label: bot.name },
                  spaceId: run.spaceId,
                  runId,
                  threadId: thread.id,
                  metadata: {
                    bound: crossing.bound,
                    used: crossing.used,
                    limit: crossing.limit,
                    enforced: crossing.enforced,
                  },
                });
              },
              prompt,
              ...(speakers &&
              (run.trigger === "user" ||
                (run.trigger === "follow_up" && sourceMessage?.role === "user"))
                ? { promptSpeaker: personSpeaker(people, run.userId) }
                : {}),
              // Keep an explicit executor override, but let the runtime select
              // cache-aware context for connections declaring a cache window.
              contextStrategy: deps.contextStrategy,
              instructions: userTurnInstructions({
                botInstructions: [
                  runIdentityInstruction(bot, run.trigger),
                  botEmail
                    ? botEmailInstruction(botEmail, {
                        // Only the tools this bot has: its owner may turn any of them off.
                        read: emailInbox && !disabledBuiltinTools.has("read_email"),
                        send:
                          emailInbox &&
                          Boolean(deps.email) &&
                          !disabledBuiltinTools.has("send_email"),
                        delete: emailInbox && !disabledBuiltinTools.has("delete_email"),
                      })
                    : "",
                ]
                  .filter(Boolean)
                  .join("\n"),
                groupContext: groupReplyOptional
                  ? [groupContext, GROUP_UNADDRESSED_REPLY_GUIDANCE].filter(Boolean).join("\n")
                  : groupContext,
                messagingContext,
                redactedMemoryContext: memoryContext
                  ? redactSecrets(memoryContext, runSecrets)
                  : undefined,
                redactedScratchpadContext: scratchpadContext
                  ? redactSecrets(scratchpadContext, runSecrets)
                  : undefined,
                redactedTicketContext: ticketContext
                  ? redactSecrets(ticketContext, runSecrets)
                  : undefined,
                hasHistoricalContext: historicalContext.length > 0,
                hasRecalledMemory: Boolean(recalledMemory),
                // A background helper is not offered the history tools, so it gets no guidance on them.
                historyRetrievalEnabled:
                  contextStrategy !== "current" &&
                  tools.some((tool) => tool.name === "search_history"),
                computerInstruction,
                pageBrowserAllowed,
                taskCatalogInstruction,
                workspaceInstruction,
                agentEnvironmentInstruction,
                botDirectory,
                pluginLine,
                agentSkillsLine,
                taughtSkillsLine,
                replyGuidance: runReplyGuidance(run.trigger, replyMode),
                // These runs get a narrow tool set, so guidance names only the tools they have.
                disabledBuiltinTools:
                  isStrategicInitiativeRun(run) || run.trigger === BACKGROUND_HELPER_TRIGGER
                    ? new Set(
                        builtinAgentTools
                          .map((tool) => tool.name)
                          .filter((name) => !strategicBuiltins.some((tool) => tool.name === name)),
                      )
                    : disabledBuiltinTools,
                offeredFleetTools: offeredFleetTools(strategicBuiltins),
                followUpsOffered: followUpsOffered(strategicBuiltins, ownerStartedRun),
                backgroundHelpersAllowed: backgroundHelpersAllowed({
                  threadBotId: thread.botId,
                  botId: bot.id,
                  trigger: run.trigger,
                }),
                userComputer,
              })
                .filter((instruction): instruction is string => Boolean(instruction))
                .join("\n\n"),
              history: runtimeHistory,
              currentTurnImages,
              currentRunRequiresImageInput,
              currentTurnImageFileFallback: Boolean(
                currentTurnImages?.length &&
                  currentTurnFiles.length &&
                  !turnBlocks?.some(
                    (block) => block.kind === "image" && block.imageHandling === "confirm",
                  ),
              ),
              tools: runtimeTools,
              // The live array: secrets learned later in the run redact too.
              secrets: runSecrets,
              model: mainRunModel,
              computerModel,
              fallbackModels: runFallbackModels.map((candidate) => ({
                provider: candidate.provider,
                id: candidate.modelId,
                ...(candidate.credentialId ? { connectionId: candidate.credentialId } : {}),
                ...(candidate.keyId ? { keyId: candidate.keyId } : {}),
              })),
              resolveFallbackModel:
                checkpointModelResolver || fallbackModelKeys.size
                  ? async (provider, modelId, connectionId, keyId) => {
                      if (checkpointModelResolver?.has(provider, modelId, connectionId))
                        return checkpointModelResolver(provider, modelId, connectionId);
                      const key = fallbackKey(provider, modelId, connectionId, keyId);
                      if (!fallbackModelKeys.has(key))
                        throw new Error("Backup model is not selected");
                      // The runtime asks for the next candidate only after the
                      // current one failed, so being asked for a different pool
                      // entry (or past the pool, once it was entered) marks the
                      // previously tried entry as failed. Best-effort: the mark
                      // only orders the settings list and the next run's start.
                      if (credential && connectionId === credential.id && keyId) {
                        if (poolKeyTried && poolKeyTried !== keyId) {
                          void markModelCredentialKeyFailed(deps.prisma, {
                            userId: run.userId,
                            keyId: poolKeyTried,
                          }).catch(() => undefined);
                        }
                        poolKeyTried = keyId;
                        poolAdvanceArmed = true;
                      } else if (poolAdvanceArmed && poolKeyTried) {
                        void markModelCredentialKeyFailed(deps.prisma, {
                          userId: run.userId,
                          keyId: poolKeyTried,
                        }).catch(() => undefined);
                        poolKeyTried = undefined;
                      }
                      return resolveConnectedModel(
                        { userId: run.userId, spaceId: run.spaceId },
                        provider,
                        modelId,
                        (values) => runSecrets.push(...values),
                        true,
                        runFallbackModels.find(
                          (candidate) =>
                            fallbackKey(
                              candidate.provider,
                              candidate.modelId,
                              candidate.credentialId,
                              candidate.keyId,
                            ) === key,
                        )?.thinkingLevel ?? null,
                        connectionId,
                        keyId,
                      );
                    }
                  : undefined,
              onModelChange: async (provider, modelId, computerMode, keyId) => {
                const roleModel =
                  [mainRunModel, computerModel].some(
                    (model) => model?.provider === provider && model.id === modelId,
                  ) || checkpointModelResolver?.hasModel(provider, modelId);
                if (!roleModel && !fallbackModelIds.has(fallbackKey(provider, modelId))) {
                  throw new Error("Model is not selected");
                }
                // The run's model is what retries and pins rerun; computer mode is a detour from it.
                if (!computerMode) {
                  const updated = await deps.prisma.run.updateMany({
                    where: {
                      id: runId,
                      status: "running",
                      leaseOwner: workerId,
                      leaseFence: fence,
                    },
                    data: { modelProvider: provider, modelId },
                  });
                  if (updated.count !== 1) {
                    throw new Error("Run lease was lost before the backup model could be used");
                  }
                }
                // A pooled key of the run's own connection took over: make it
                // the connection's active entry, so the next run starts on the
                // key that worked (and its prompt cache stays warm).
                if (
                  keyId &&
                  credential &&
                  provider === mainRunModel.provider &&
                  modelId === mainRunModel.id &&
                  mainRunModel.connectionId === credential.id
                ) {
                  await activateModelCredentialKey(deps.prisma, {
                    userId: run.userId,
                    credentialId: credential.id,
                    keyId,
                  }).catch(() => undefined);
                }
                activeModel["model.provider"] = provider;
                activeModel["model.id"] = modelId;
              },
              resumeFromCheckpoint: takeoverResume?.checkpoint,
              turnCheckpoint,
              onCheckpoint: async (capture, executionId) => {
                effects.pendingTurnCheckpoints.set(executionId, capture);
              },
              resumeToolResult: {
                content: [{ type: "text", text: takeoverResume?.promptNote ?? taskPrompt }],
              },
              script,
              allowSilentEmpty: allowSilentEmptyRun,
              emptyResponseText,
              executeTool: scripted
                ? undefined
                : async (name, args, executionId, route, observer) => {
                    const markBrowserUsed = (toolName: string) => {
                      if (
                        toolName === "browser_navigate" ||
                        toolName === "browser_snapshot" ||
                        toolName === "browser_act" ||
                        toolName === "web_fetch" ||
                        toolName === "computer_act" ||
                        toolName === "computer_observe"
                      ) {
                        computerUse.browserUsed = true;
                      }
                    };
                    const dispatchSingleTool = async (
                      toolName: string,
                      toolArgs: Record<string, unknown>,
                    ) => {
                      if (toolName === OCR_REVIEW_TOOL_NAME) {
                        const result = await runOpenCodeReview({
                          cwd: typeof toolArgs.cwd === "string" ? toolArgs.cwd : undefined,
                          mode:
                            toolArgs.mode === "native" ||
                            toolArgs.mode === "verify" ||
                            toolArgs.mode === "delegate"
                              ? toolArgs.mode
                              : "delegate",
                          from: typeof toolArgs.from === "string" ? toolArgs.from : undefined,
                          commit: typeof toolArgs.commit === "string" ? toolArgs.commit : undefined,
                          findings: Array.isArray(toolArgs.findings)
                            ? (toolArgs.findings as CandidateReviewFinding[])
                            : undefined,
                        });
                        return {
                          kind: "agent_tool_result" as const,
                          content: [{ type: "text" as const, text: JSON.stringify(result) }],
                        };
                      }
                      if (toolName === OCR_SCAN_TOOL_NAME) {
                        const result = await runOpenCodeScan({
                          cwd: typeof toolArgs.cwd === "string" ? toolArgs.cwd : undefined,
                          targetPath:
                            typeof toolArgs.targetPath === "string"
                              ? toolArgs.targetPath
                              : undefined,
                          mode: toolArgs.mode === "native" ? "native" : "delegate",
                        });
                        return {
                          kind: "agent_tool_result" as const,
                          content: [{ type: "text" as const, text: JSON.stringify(result) }],
                        };
                      }
                      if (
                        toolName === SYSTEM_RESOURCES_TOOL_NAME ||
                        toolName === SYSTEM_CLEANUP_TOOL_NAME
                      ) {
                        const resultText = await runSystemResourcesTool(
                          toolName,
                          toolArgs as Record<string, unknown>,
                          {
                            supervisorUrl: process.env.SANDBOX_SUPERVISOR_URL,
                            supervisorToken: process.env.SANDBOX_SUPERVISOR_TOKEN,
                            browserUrl:
                              process.env.MOLIPANDA_URL || "http://host.docker.internal:8765",
                          },
                        );
                        return {
                          kind: "agent_tool_result" as const,
                          content: [{ type: "text" as const, text: resultText }],
                        };
                      }
                      if (
                        toolName === APIFY_LIST_ACTORS_TOOL_NAME ||
                        toolName === APIFY_RUN_ACTOR_TOOL_NAME ||
                        toolName === APIFY_GET_DATASET_TOOL_NAME
                      ) {
                        const text = await runApifyTool(toolName, toolArgs, apifyApiKey, {
                          signal: context.signal,
                        });
                        return {
                          kind: "agent_tool_result" as const,
                          content: [{ type: "text" as const, text }],
                        };
                      }
                      if (
                        toolName === MONID_DISCOVER_TOOL_NAME ||
                        toolName === MONID_INSPECT_TOOL_NAME ||
                        toolName === MONID_RUN_TOOL_NAME ||
                        toolName === MONID_BALANCE_TOOL_NAME
                      ) {
                        const text = await runMonidTool(toolName, toolArgs, monidApiKey, {
                          signal: context.signal,
                        });
                        return {
                          kind: "agent_tool_result" as const,
                          content: [{ type: "text" as const, text }],
                        };
                      }
                      markBrowserUsed(toolName);
                      return applyTool(ctx, toolName, toolArgs, executionId, route, observer);
                    };
                    if (name === CODE_MODE_TOOL_NAME && codeModeBuilt) {
                      const code = typeof args.code === "string" ? args.code : "";
                      const timeoutMs =
                        typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
                      const output = await executeCodeMode({
                        code,
                        bundle: codeModeBuilt.bundle,
                        timeoutMs,
                        signal: context.signal,
                        invokeTool: (innerName, innerArgs) =>
                          dispatchSingleTool(innerName, innerArgs),
                      });
                      return formatCodeModeToolResult(output);
                    }
                    return dispatchSingleTool(name, args);
                  },
              resolveModel: scripted
                ? undefined
                : (provider, modelId) =>
                    resolveConnectedModel(run, provider, modelId, (values) =>
                      runSecrets.push(...values),
                    ),
              resolveSubagentModel: scripted
                ? undefined
                : async () => {
                    // The member's helper model — the subagent role — when they set one. A
                    // helper runs it instead of this run's model; an unset or unrunnable
                    // choice answers null, so the helper follows this run's model.
                    const { primary } = await appliedModelRole(deps.prisma, run, "subagent");
                    if (!primary) return null;
                    try {
                      return await resolveConnectedModel(
                        run,
                        primary.provider,
                        primary.modelId,
                        (values) => runSecrets.push(...values),
                        false,
                        primary.thinkingLevel ?? null,
                        primary.credentialId,
                      );
                    } catch (error) {
                      getLogger().warn("subagent model unavailable; helper follows the run model", {
                        runId: run.id,
                        "model.provider": primary.provider,
                        "model.id": primary.modelId,
                        error,
                      });
                      return null;
                    }
                  },
              onToolCompleted: (completion) => {
                if (effects.restoredPending?.executionId === completion.executionId)
                  effects.restoredPending = undefined;
                if (!completion.paused)
                  effects.pendingTurnCheckpoints.delete(completion.executionId);
                const outcome = toolCompletionOutcome(completion);
                if (outcome) state.reply.toolOutcomes.set(completion.executionId, outcome);
                const audited = appendToolCompletionAudit(
                  deps,
                  {
                    spaceId: run.spaceId,
                    threadId: thread.id,
                    botId: bot.id,
                    runId,
                  },
                  completion,
                  runSecrets,
                );
                state.toolResults.set(
                  completion.executionId,
                  toolResultFingerprint(completion.result, completion.error),
                );
                return audited;
              },
              claimSteering: (seenIds) =>
                claimRunSteering(
                  deps,
                  {
                    threadId: thread.id,
                    botId: bot.id,
                    runId,
                    leaseOwner: workerId,
                    leaseFence: fence,
                  },
                  seenIds,
                  context,
                  pendingTurnFiles,
                  {
                    messageId: currentTurnMessage?.id,
                    hasImages: Boolean(currentTurnImages?.length),
                  },
                ),
            }),
            {
              ...context,
              signal: AbortSignal.any([context.signal, ctx.runtimeAbortController.signal]),
            },
          );
          if (await consumeRunEvents(ctx, runtimeEvents)) return;
          if (await interruptedByShutdown()) return;
          await handOffIfToolLimitStopped(ctx);
          await completeRun(ctx);
        } catch (turnError) {
          if (await interruptedByShutdown()) return;
          let caughtError = turnError;
          if (handoffEndedTurn(state, caughtError)) {
            try {
              await completeRun(ctx);
              return;
            } catch (completionError) {
              caughtError = completionError;
            }
          }
          await failRun(ctx, caughtError, {
            ownCredential: resolved.ownCredential,
            active: activeModel,
          });
        }
      } catch (setupError) {
        await retryRunSetup(
          deps,
          run,
          { id: attempt.id, workerId, fence },
          {
            resumeCheckpoint,
            heldForTakeover,
            dispatchHandedOff,
            leaseValid: lease.valid,
            secrets: runSecrets,
          },
          setupError,
        );
      } finally {
        getLogger().info("run.computer", {
          "run.id": runId,
          trigger: run.trigger,
          reason: computerUse.reason,
          tool: computerUse.tool,
          ready: Boolean(computerUse.screenRelease),
        });
        detachShutdown?.();
        clearInterval(heartbeat);
        await finishRunAttempt(
          deps,
          run,
          { id: attempt.id, workerId, fence },
          { lease, computerUse, computerLease },
          {
            endRunConnectorState,
            settleHelpers,
            browser: {
              provider: browser,
              autoStopEnabled: autoStopBrowserEnabled,
              fallbackComputers: [
                {
                  id: run.botId,
                  botId: run.botId,
                  kind: "docker",
                  providerRef: run.botId,
                },
              ],
            },
          },
        );
      }
    },
  };
}

/**
 * When the tool-call fuse stopped this turn, queue the run that carries on.
 *
 * The fuse bounds one turn's cost, so a task that needs more than the fuse used to stop dead and
 * wait for the owner to type "continue" — often mid-build, and sometimes right after the bot had
 * announced a commit that then silently never happened. A continuation keeps every turn bounded
 * while letting the task finish on its own, which is the behaviour the owner asked for.
 *
 * Only the tool-call bound is handed off. The token and cost bounds are operator policy about how
 * much a run may spend; silently starting another run after one hits them would defeat them.
 *
 * Best effort: a continuation that cannot be created must not stop the run from finalizing, so a
 * failure here is logged and the run completes as it would have without this.
 */
export async function handOffIfToolLimitStopped(ctx: RunContext): Promise<void> {
  const { deps, run } = ctx;
  const budget = spentToolCallBudget(ctx.runId);
  if (budget?.exceeded !== "tool_calls") return;
  try {
    const progress = ctx.state.reply.assistantTurnText;
    const continuationId = await deps.prisma.$transaction(async (tx) => {
      const created = await createToolLimitContinuation(tx, run, progress);
      return created?.runId ?? null;
    });
    // No event here: the successor is only queued, and `run.started` belongs to the turn that
    // actually begins. The stopped run's own `run.completed`, written by the caller right after
    // this, is what tells a connected client the thread moved on.
    if (!continuationId) return;
    await deps.jobs.enqueue(runContinueJob(continuationId));
    getLogger().info("run.tool_limit.continued", {
      "run.id": run.id,
      "run.continuation": continuationId,
      "run.tool_calls": budget.toolCalls.used,
    });
  } catch (error) {
    getLogger().error("run.tool_limit.continuation_failed", error);
  }
}

/**
 * A run acts with its sender's accounts, so it must not start or resume once they have left
 * the Space. Leaving cancels their runs; this closes the gap for anything that slipped past.
 */
async function cancelRunOfFormerMember(
  deps: ExecutorDeps,
  run: {
    id: string;
    spaceId: string;
    userId: string;
    threadId: string;
    botId: string;
  },
): Promise<boolean> {
  const member = await deps.prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: run.spaceId, userId: run.userId } },
    select: { id: true },
  });
  if (member) return false;
  const cancelled = await deps.prisma.$transaction(async (tx) => {
    const current = await tx.run.findUnique({
      where: { id: run.id },
      select: {
        id: true,
        taskId: true,
        userId: true,
        spaceId: true,
        status: true,
      },
    });
    if (!current || isTerminal(current.status as RunStatus)) return null;
    const [stopped] = await cancelRunsInTransaction(tx, [current], new Date());
    if (!stopped) return null;
    const event = await appendEventInTransaction(tx, {
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      runId: run.id,
      type: "run.cancelled",
      payload: {},
    });
    // Remaining members' messages waited behind this run; give them their own.
    const continuationId = await createPendingSteeringRun(tx, run);
    return { seq: event.seq, continuationId };
  });
  if (!cancelled) return true;
  await deps.events.notify(run.threadId, cancelled.seq).catch(() => undefined);
  if (cancelled.continuationId) await deps.jobs.enqueue(runContinueJob(cancelled.continuationId));
  return true;
}
