import type { AgentRunModel, SemanticMemoryProvider } from "@rakazo/adapter-kit";
import type { TeamChatAccess } from "@rakazo/contracts";
import {
  commandVariableName,
  hasLab,
  resolveLabs,
  spaceToolAllowed,
  spaceToolKey,
} from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  expandSkillReferencesInPrompt,
  isMessagingChannelRun,
  messagingChannelId,
} from "@rakazo/core";
import {
  businessChatOfRun,
  businessComputerSharedWithOthers,
  effectiveMemoryScope,
  expireRunToolQuestions,
  isPrivateBot,
  isSoloPersonalSpace,
  loadRunHistoryMessages,
  loadRunTurnState,
  ModelLockedError,
  measureContentRead,
  organizationPolicyForSpace,
  privateMemberOfRun,
  readMessageBlocks,
  readSpacePolicy,
  settingsTarget,
  teamChatRunAccess,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { cloudAgentsForActor } from "../../cloud-agents/cloud-agent-service.js";
import { screenLeaseIdForRun } from "../../computers/computer-lifecycle.js";
import {
  isLostPinnedModel,
  PINNED_COMPUTER_MODEL_LOST_RUN_ERROR,
  turnCheckpointModelResolver,
} from "../../computers/computer-model-settings.js";
import { privateChatComputer } from "../../computers/member-computers.js";
import { formatAgentEnvironmentInstruction } from "../../computers/sandbox/agent-environment.prompt.js";
import { credentialProxyInstruction } from "../../credential-proxy/credential-proxy.prompt.js";
import {
  connectedContext,
  loadLivePlugins,
  persistLivePluginConnections,
  selectRunConnections,
} from "../../integrations/connection-context.js";
import { loadBotMessageContext } from "../../messaging/bot-messages.js";
import { isUnverifiedSenderClientNonce } from "../../messaging/intake/message-nonce.js";
import { resolveMainModelSettings } from "../../models/model-roles.js";
import {
  findConnectedModelCredential,
  runModelChoice,
  UNKNOWN_PROVIDER_MODEL,
} from "../../models/model-selection.js";
import { loadPurchaseRedactions } from "../../payments/purchase-service.js";
import {
  mergeConnectedPlugins,
  needsLivePluginSync,
  personalComposioConnections,
} from "../../providers/integration/composio/composio-connector.js";
import { routineTimerScheduledFor } from "../../routines/routine-coalescing.js";
import { routineModelConnection } from "../../routines/routine-model.js";
import { routineRunUsesOwnerComputer } from "../../routines/routine-owner-computer.js";
import { routineTaskInstructions } from "../../routines/routine-watch.js";
import { isPersonalCheckIn, PROACTIVE_PREFIX } from "../../routines/strategic-initiative.js";
import {
  LEGACY_HISTORY_WINDOW_SIZE,
  MAX_COMPACTED_SUMMARY_CHARS,
} from "../../runtime/context/history-compaction.js";
import {
  restoreComputerModels,
  restoreTurnModel,
} from "../../runtime/pi/tools/pi-runtime-computer-mode.js";
import {
  loadCommandVariables,
  loadLoginPasswordRedactions,
  loadRunCodeRedactions,
  loadRunLoginRedactions,
} from "../../secrets/bot-secrets.js";
import { helperToolAllowed } from "../../tasks/background-helpers.js";
import { runningHelpers } from "../../tasks/running-helpers.js";
import { loadRunCatalog } from "../../tools/skill-tools.js";
import { mayContainSkillBody } from "../lifecycle/routine-skills.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { bindRunShutdown } from "../lifecycle/run-attempt.js";
import { PausedTurnModelUnlistedError } from "../lifecycle/run-lifecycle.js";
import {
  isDelegatedRun,
  loadRunOrigin,
  RunOriginUnauthorizedError,
} from "../lifecycle/run-origin.js";
import { BUILTIN_AGENT_TOOL_NAMES } from "../tools/run-tool-selection.js";
import { runReplaysToolHistory } from "../turn/tool-step-calls.js";
import { checkpointNeedsDirectConnectorTools } from "../turn/turn-checkpoint.js";
import type { AssemblyTiming } from "./assembly-timing.js";
import type { HistoryReach } from "./run-instructions.prompt.js";
import { BOT_DIRECTORY_LIMIT } from "./run-instructions.prompt.js";

// A user run cannot have recorded turn state before its first fenced lease.
// Treat incomplete snapshots conservatively and keep the full resume path.
export function isFreshChat({ run, fence }: RunHold) {
  return (
    run.trigger === "user" &&
    run.status === "queued" &&
    run.leaseFence === 0 &&
    fence === 1 &&
    run.startedAt === null &&
    run.checkpoint === null
  );
}

export async function loadSavedTurn(services: RunExecutorServices, hold: RunHold) {
  const { resolveConnectedModel } = services;
  const { deps, run, secrets: runSecrets } = hold;
  // The checkpoint can pin accounts independently of the current model settings.
  let saved: Awaited<ReturnType<typeof loadRunTurnState>> | undefined;
  let checkpointLoadError: Error | undefined;
  try {
    if (!isFreshChat(hold)) saved = await loadRunTurnState(deps.prisma, run);
  } catch (error) {
    checkpointLoadError = error instanceof Error ? error : new Error("Unsupported turn checkpoint");
  }
  const turnCheckpoint = saved?.turnCheckpoint;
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
  const checkpointModelResolver = turnCheckpointModelResolver(
    turnCheckpoint,
    checkpointIdentity,
    resolveCheckpointModel,
  );
  const { computerMode: savedComputerMode, backupModel: savedBackup } =
    checkpointModelResolver?.checkpoint ?? {};
  let pinnedTurnModels: { main: AgentRunModel; computer?: AgentRunModel } | undefined;
  let pinnedTurnFailure: string | undefined;
  if (savedComputerMode || savedBackup) {
    try {
      const resolver = { resolveFallbackModel: checkpointModelResolver };
      if (savedComputerMode)
        pinnedTurnModels = await restoreComputerModels(resolver, savedComputerMode);
      else if (savedBackup)
        pinnedTurnModels = { main: await restoreTurnModel(resolver, savedBackup) };
    } catch (error) {
      const unlisted = error instanceof Error && error.message === UNKNOWN_PROVIDER_MODEL;
      // A paused turn whose model or account is gone cannot resume; retrying will not help.
      if (isLostPinnedModel(error))
        pinnedTurnFailure = unlisted
          ? new PausedTurnModelUnlistedError().message
          : PINNED_COMPUTER_MODEL_LOST_RUN_ERROR;
      // A failed catalog read reports this too, so setup tries again before giving up.
      else if (unlisted) throw new PausedTurnModelUnlistedError();
      else throw error;
    }
  }
  return {
    turnCheckpoint,
    pendingWorkspaceSave: saved?.pendingWorkspaceSave,
    introEffects: saved?.introEffects ?? [],
    checkpointLoadError,
    storedTurnCheckpoint,
    resolveCheckpointModel,
    checkpointModelResolver,
    savedComputerMode,
    pinnedTurnModels,
    pinnedTurnFailure,
  };
}

export type SavedTurn = Awaited<ReturnType<typeof loadSavedTurn>>;

/** Messages a routine running alongside its chat reads: the chat's latest, as people saw them. */
export const ROUTINE_RECENT_MESSAGES = 10;
/** Replies of the routine's own earlier runs it also reads, so it can tell what is new. */
export const ROUTINE_EARLIER_RESULTS = 2;

/**
 * How much of the chat a run reads. A routine that runs in its chat reads all of it; one that runs
 * alongside and personal checks read recent owner turns and earlier results. Creation intros
 * and other check-ins read none.
 */
export function runHistoryReach(run: {
  trigger: string;
  clientNonce?: string | null;
  routine?: { inChat: boolean } | null;
}): HistoryReach {
  if (run.trigger === "created") return "none";
  if (run.trigger !== "routine") return "all";
  if (isPersonalCheckIn(run)) return "recent";
  if (!run.routine) return "none";
  return run.routine.inChat ? "all" : "recent";
}

/** Compaction cursor a normal chat read can start after without loading discarded rows. */
export function compactedHistoryCursor(
  thread: {
    externalConversationId?: string | null;
    historyCompactedUpToSeq?: number | null;
    historyCompactionSummary?: string | null;
  },
  options: { routine: boolean; groupTurn: boolean },
): number | undefined {
  if (options.routine || options.groupTurn || thread.externalConversationId) return undefined;
  const cursor = thread.historyCompactedUpToSeq;
  const summary = thread.historyCompactionSummary?.trim();
  if (cursor == null || !summary || summary.length > MAX_COMPACTED_SUMMARY_CHARS) return undefined;
  return cursor;
}

/** Whether descending `rows` cover `cursor + 1 .. cursor + rows.length` with no gaps. */
export function isContiguousAfterCursor(rows: ReadonlyArray<{ seq: number }>, cursor: number) {
  return rows.every((row, index) => row.seq === cursor + rows.length - index);
}

export async function loadRunRecords(
  services: RunExecutorServices,
  hold: RunHold,
  parts: { saved: SavedTurn; timing: AssemblyTiming },
) {
  const { contextStrategy, credentialProxy } = services;
  const { deps, run, secrets: runSecrets } = hold;
  const { pinnedTurnModels } = parts.saved;
  const origin = await loadRunOrigin(deps.prisma, run);
  if (isDelegatedRun(run.trigger) && run.delegatedFromRunId && !origin)
    throw new RunOriginUnauthorizedError();
  const conversationRun = origin ?? run;
  const messagingSource =
    conversationRun.trigger === "messaging" && conversationRun.sourceMessageId
      ? await deps.prisma.message.findUnique({
          where: { id: conversationRun.sourceMessageId },
          select: { id: true, blocks: true, clientNonce: true },
        })
      : null;
  const source = messagingSource ? readMessageBlocks(messagingSource) : undefined;
  const sourceBlocks = source?.blocks;
  const channelId = messagingChannelId(sourceBlocks);
  // A source that lost entries may have lost its channel marker: the run gets a channel's
  // limits, and its reply is not sent to a chat app (see MessagingDelivery.deliverRun).
  const messagingChannelRun =
    isMessagingChannelRun(conversationRun.trigger, sourceBlocks) || source?.intact === false;
  // Without the marker nothing says which of the thread's messages that channel may see,
  // so the run reads only the message that woke it and gets no history tools.
  const unknownChannelSourceId =
    messagingChannelRun && !channelId ? messagingSource?.id : undefined;
  const ownerComputerRoutine = await routineRunUsesOwnerComputer(deps.prisma, run);
  const historyReach = runHistoryReach(run);
  // Skip fetching and decrypting toolHistory whenever the trigger or channel already rules out replay.
  const mayReplayToolHistory = runReplaysToolHistory(run.trigger, {
    fromUser: true,
    nonOwnerChat: (isDelegatedRun(run.trigger) && !origin) || messagingChannelRun,
  });
  const vaultScope = settingsTarget(deps.prisma, run, "credentials").then((vault) => ({
    userId: run.userId,
    spaceId: run.spaceId,
    botId: run.botId,
    vault,
  }));
  const threadPromise = deps.prisma.thread.findUniqueOrThrow({
    where: { id: run.threadId },
    // Two members are enough to tell a shared Space from a personal one.
    include: { space: { select: { memberships: { select: { id: true }, take: 2 } } } },
  });
  const historyLimit =
    historyReach === "recent" ? ROUTINE_RECENT_MESSAGES : LEGACY_HISTORY_WINDOW_SIZE;
  const historyGroupTurn =
    run.trigger === BACKGROUND_HELPER_TRIGGER
      ? undefined
      : channelId
        ? { channelId }
        : unknownChannelSourceId
          ? { sourceMessageId: unknownChannelSourceId }
          : undefined;
  const personalCheck = isPersonalCheckIn(run);
  const historySource = personalCheck
    ? { personalPrefix: PROACTIVE_PREFIX }
    : run.trigger === "routine" && run.routineId
      ? { routineId: run.routineId }
      : undefined;
  const historyRoutine = historySource
    ? {
        ...historySource,
        // Keep recent owner decisions visible even when scheduled reports fill the window.
        ownerMessages: historyReach === "recent" ? ROUTINE_RECENT_MESSAGES : 0,
        earlierResults: historyReach === "recent" ? ROUTINE_EARLIER_RESULTS : 0,
      }
    : undefined;
  const messagesPromise = threadPromise.then((loadedThread) =>
    parts.timing.measure("history_load", () =>
      measureContentRead(parts.timing.historyRead, async () => {
        const compactedCursor = compactedHistoryCursor(loadedThread, {
          routine: Boolean(historyRoutine),
          groupTurn: Boolean(historyGroupTurn),
        });
        const rows = await loadRunHistoryMessages(
          deps.prisma,
          run,
          historyLimit,
          historyGroupTurn,
          historyRoutine,
          {
            includeToolHistory: mayReplayToolHistory,
            ...(compactedCursor !== undefined ? { afterSeq: compactedCursor } : {}),
          },
        );
        const resolved =
          compactedCursor === undefined ||
          rows.length === historyLimit ||
          (isContiguousAfterCursor(rows, compactedCursor) &&
            (!run.sourceMessageId || rows.some((row) => row.id === run.sourceMessageId)))
            ? rows
            : // Fall back to the full legacy window if the uncompacted range has a gap or predates
              // the current source message, matching selectCompactedHistory.
              await loadRunHistoryMessages(
                deps.prisma,
                run,
                historyLimit,
                historyGroupTurn,
                historyRoutine,
                { includeToolHistory: mayReplayToolHistory },
              );
        parts.timing.historyRows(resolved.length);
        return resolved;
      }),
    ),
  );
  // Observed early so an error before readThreadHistory never becomes an unhandled rejection.
  void bestEffort("load run history", messagesPromise);
  const [
    policy,
    _organizationPolicy,
    sourceMessage,
    bot,
    runUser,
    thread,
    peerMessage,
    task,
    { storedConnections, agentSkills },
    { main, mainRole },
    settings,
    configuredMemory,
    savedSkills,
    { env: initialBotCommandEnvironment, redactions: commandRedactions },
    savedLoginPasswordRedactions,
    purchaseRedactions,
    runLoginRedactions,
    runCodeRedactions,
  ] = await Promise.all([
    readSpacePolicy(deps.prisma, run.spaceId),
    // Warm the read cache alongside spacePolicy so connector discovery avoids a serial hop.
    typeof deps.prisma.space?.findUniqueOrThrow === "function"
      ? bestEffort(
          "preload organization policy",
          organizationPolicyForSpace(deps.prisma, run.spaceId),
        )
      : undefined,
    loadRunSourceMessage(hold),
    deps.prisma.bot.findUniqueOrThrow({
      where: { id: run.botId },
      include: { computer: true },
    }),
    deps.prisma.user
      .findUnique({
        where: { id: run.userId },
        select: { labs: true, timezone: true, composerModelPicker: true },
      })
      .then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const, value: null }),
      ),
    threadPromise,
    run.trigger === "bot_message"
      ? loadBotMessageContext(deps.prisma, run.sourceMessageId)
      : Promise.resolve(undefined),
    deps.prisma.run.findUniqueOrThrow({
      where: { id: run.id },
      select: {
        prompt: true,
        routinePromptLength: true,
        routinePromptSnapshot: true,
        routinePromptPluginFree: true,
      },
    }),
    loadRunCatalog(deps.prisma, run),
    pinnedTurnModels
      ? Promise.resolve({ main: null, mainRole: undefined })
      : resolveMainModelSettings(deps, run),
    deps.prisma.deploymentSettings.findUnique({
      where: { id: "default" },
    }),
    deps.memoryProviders.resolve(run.spaceId),
    deps.prisma.taughtSkill.findMany({
      where: { botId: run.botId, spaceId: run.spaceId, status: "saved" },
    }),
    vaultScope.then((scope) => loadCommandVariables(deps.prisma, deps.secretStore, scope)),
    vaultScope.then((scope) => loadLoginPasswordRedactions(deps.prisma, deps.secretStore, scope)),
    deps.paymentWallet ? loadPurchaseRedactions(deps, run) : [],
    isFreshChat(hold) ? [] : loadRunLoginRedactions(deps.prisma, deps.secretStore, run, run.id),
    isFreshChat(hold) ? [] : loadRunCodeRedactions(deps.prisma, deps.secretStore, run, run.id),
  ]);
  const owner: { labs: string[]; timezone?: string | null } | null =
    bot.userId === run.userId && runUser.ok
      ? runUser.value
      : await deps.prisma.user.findUnique({
          where: { id: bot.userId },
          select: { labs: true },
        });
  // Timer ticks and manual snapshots never append watch data, even when they quote its marker.
  const routineInstructions =
    run.trigger !== "routine"
      ? undefined
      : task.routinePromptLength != null
        ? task.prompt.slice(0, task.routinePromptLength)
        : task.routinePromptSnapshot ||
            (run.routineId && routineTimerScheduledFor(run.routineId, run.clientNonce))
          ? task.prompt
          : routineTaskInstructions(task.prompt);
  // A manual snapshot can contain a personal plugin that has since been disabled.
  if (
    routineInstructions !== undefined &&
    !task.routinePromptPluginFree &&
    (task.routinePromptSnapshot || mayContainSkillBody(routineInstructions)) &&
    !(await organizationPolicyForSpace(deps.prisma, run.spaceId)).allowPersonalPlugins
  ) {
    if (!task.routinePromptSnapshot) throw new RunOriginUnauthorizedError();
    const saved =
      run.routineId &&
      (await deps.prisma.routine.findUnique({
        where: { id: run.routineId, spaceId: run.spaceId, botId: run.botId },
        select: { prompt: true },
      }));
    if (
      !saved ||
      (routineInstructions !== saved.prompt &&
        routineInstructions !== expandSkillReferencesInPrompt(saved.prompt, agentSkills))
    )
      throw new RunOriginUnauthorizedError();
  }
  // Team chat reaches people besides the owner, so their runs get a group channel's limits.
  const conversationThread = origin?.thread ?? thread;
  const teamChatConversationId =
    conversationRun.trigger === "messaging" ? conversationThread.externalConversationId : null;
  const teamChat = teamChatConversationId
    ? await teamChatRunAccess(deps.prisma, {
        externalConversationId: teamChatConversationId,
        sourceClientNonce: messagingSource?.clientNonce,
      })
    : undefined;
  const teamChatAccess: TeamChatAccess =
    !messagingChannelRun && teamChat ? teamChat.access : "channel";
  const nonOwnerMessagingRun = messagingChannelRun || (teamChat ? !teamChat.fromOwner : false);
  const nonOwnerChatRun = (isDelegatedRun(run.trigger) && !origin) || nonOwnerMessagingRun;
  const replaysToolHistory = runReplaysToolHistory(run.trigger, {
    fromUser: sourceMessage?.role === "user",
    nonOwnerChat: nonOwnerChatRun,
  });
  const effectiveLabs = resolveLabs(owner?.labs, deps.deploymentLabs);
  const calendarEnabled = hasLab(effectiveLabs, "calendar");
  // Encoded forms too: read_file redacts with these values before any shell command runs.
  // Read here only to hide the values and to tell the model the variables' names: no
  // command has them yet, so nothing is recorded as used until the shell tool sends one.
  runSecrets.push(...commandRedactions);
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
  // For a Linux shell, which goes through the credential proxy when the vault gives this bot one.
  const shellProxyInstruction =
    credentialProxy &&
    initialBotCommandEnvironment[commandVariableName(credentialProxy.credentialName)]
      ? credentialProxyInstruction(credentialProxy.displayName)
      : undefined;
  // A new routine turn follows the bot when its own connection went away. A saved
  // turn must resume on its original model, and a Space lock always wins.
  const routineConnection =
    run.modelPinned &&
    (run.trigger === "routine" || run.trigger === "webhook") &&
    !policy.model &&
    !parts.saved.storedTurnCheckpoint &&
    run.modelProvider &&
    run.modelId
      ? await routineModelConnection(
          {
            ...deps,
            billingEnabled: deps.billingEnabled ?? settings?.modelCreditsEnabled === true,
            deployment: deps.deploymentModelConfigured ? undefined : null,
          },
          run,
          run.modelProvider,
          run.modelId,
          run.thinkingLevel,
        )
      : undefined;
  const routineDeployment = Boolean(routineConnection && "deployment" in routineConnection);
  const routineFallback = Boolean(
    routineConnection && !routineDeployment && !routineConnection.credential,
  );
  const ownChoice = runModelChoice(routineFallback ? { ...run, modelPinned: false } : run, bot);
  const modelChoice = policy.model
    ? {
        modelProvider: policy.model.provider,
        modelId: policy.model.modelId,
        thinkingLevel:
          !ownChoice.modelProvider ||
          (ownChoice.modelProvider === policy.model.provider &&
            ownChoice.modelId === policy.model.modelId)
            ? ownChoice.thinkingLevel
            : null,
      }
    : ownChoice;
  const hasModelOverride = Boolean(modelChoice.modelProvider && modelChoice.modelId);
  const [overrideCredential, privateMemberUserId] = await Promise.all([
    !pinnedTurnModels && !routineDeployment && hasModelOverride && modelChoice.modelProvider
      ? (routineConnection?.credential ??
        findConnectedModelCredential(
          deps.prisma,
          deps.secretStore,
          run,
          modelChoice.modelProvider,
          modelChoice.modelId,
          { preferredCredentialId: modelChoice.modelCredentialId },
        ))
      : Promise.resolve(null),
    privateMemberOfRun(deps.prisma, run, thread),
  ]);
  const soloPersonalBot =
    personalCheck &&
    !isPrivateBot(bot) &&
    thread.botId === bot.id &&
    (await isSoloPersonalSpace(deps.prisma, bot.spaceId, run.userId));
  const personalCheckAllowed =
    personalCheck &&
    bot.proactiveEnabled &&
    bot.primaryForUserId === run.userId &&
    !bot.archivedAt &&
    bot.userId === run.userId &&
    ((isPrivateBot(bot) && privateMemberUserId === run.userId) || soloPersonalBot);
  const memberComputer =
    privateMemberUserId && !personalCheck
      ? await privateChatComputer(deps.prisma, bot, privateMemberUserId)
      : undefined;
  const businessChat =
    !privateMemberUserId &&
    !isPrivateBot(bot) &&
    (thread.externalConversationId || thread.helperBotId)
      ? await businessChatOfRun(deps.prisma, run.id)
      : null;
  const businessComputerOff = businessChat
    ? await businessComputerSharedWithOthers(deps.prisma, bot, businessChat.memberUserId)
    : false;
  return {
    sourceMessage,
    personalCheckAllowed,
    privateMemberUserId,
    // A private bot's shared computer is off for every chat (a private chat gets its member's
    // own), and a Business chat stays off any computer another Space member can reach.
    computerOff:
      (!memberComputer && (Boolean(privateMemberUserId) || isPrivateBot(bot))) ||
      businessComputerOff,
    historyReach,
    ownerComputerRoutine,
    routineInstructions,
    origin,
    conversationRun,
    conversationThread,
    sourceBlocks,
    channelId,
    messagingChannelRun,
    unknownChannelSourceId,
    bot: memberComputer ? { ...bot, computerId: memberComputer.id, computer: memberComputer } : bot,
    thread,
    messages: messagesPromise,
    contextStrategy,
    peerMessage,
    task,
    storedConnections: storedConnections.filter(
      (row) =>
        (!personalCheck ||
          (personalCheckAllowed && row.status === "connected" && !row.organizationId)) &&
        spaceToolAllowed(policy.allowedTools, [spaceToolKey("app", row.provider)]),
    ),
    main,
    mainRole,
    ownerTimeZone: owner?.timezone,
    settings,
    configuredMemory,
    // A member's private skills reach only their own private chat.
    savedSkills: savedSkills.filter(
      (skill) => !skill.memberUserId || skill.memberUserId === privateMemberUserId,
    ),
    agentSkills,
    teamChatAccess,
    nonOwnerMessagingRun,
    nonOwnerChatRun,
    unverifiedSenderRun: isUnverifiedSenderClientNonce(messagingSource?.clientNonce),
    storedTurnCheckpoint: parts.saved.storedTurnCheckpoint,
    checkpointNeedsDirectTools: checkpointNeedsDirectConnectorTools(
      parts.saved.turnCheckpoint,
      BUILTIN_AGENT_TOOL_NAMES,
    ),
    replaysToolHistory,
    calendarEnabled,
    agentEnvironmentInstruction,
    shellProxyInstruction,
    modelChoice,
    routineFallback,
    routineDeployment,
    policy,
    modelLocked: Boolean(policy.model),
    composerModelPicker: Boolean(
      runUser.ok && runUser.value && runUser.value.composerModelPicker !== false,
    ),
    // A saved turn can't switch models midway, so a lock set since it started ends it.
    lockedTurnError:
      policy.model &&
      pinnedTurnModels &&
      (pinnedTurnModels.main.provider !== policy.model.provider ||
        pinnedTurnModels.main.id !== policy.model.modelId)
        ? new ModelLockedError().message
        : undefined,
    overrideCredential,
  };
}

export type RunRecords = Awaited<ReturnType<typeof loadRunRecords>>;

export async function connectRun(
  services: RunExecutorServices,
  hold: RunHold,
  parts: { records: RunRecords; timing: AssemblyTiming },
) {
  const { executorDeps } = services;
  const { deps, run, runId, fence, computerLease, lease } = hold;
  const {
    bot,
    configuredMemory,
    nonOwnerMessagingRun,
    privateMemberUserId,
    storedConnections,
    teamChatAccess,
    thread,
  } = parts.records;
  const runAbortController = new AbortController();
  const toolAbortController = new AbortController();
  hold.abort.controller = runAbortController;
  if (!lease.valid) runAbortController.abort();
  bindRunShutdown(hold, deps.shutdownSignal);
  const nonOwnerAppsHidden = nonOwnerMessagingRun && teamChatAccess !== "knowledge_and_apps";
  let connectedPlugins: typeof storedConnections = [];
  if (!nonOwnerAppsHidden) {
    const composioRows = personalComposioConnections(storedConnections);
    let liveSlugs: string[] = [];
    if (!isPersonalCheckIn(run) && needsLivePluginSync(composioRows)) {
      const listing = await parts.timing.measure("live_plugins", () =>
        loadLivePlugins(deps.listConnectedPlugins, run.userId),
      );
      if (listing.ok) {
        liveSlugs = listing.slugs;
        await bestEffort(
          "save live plugin connections",
          persistLivePluginConnections(deps.prisma, run, composioRows, listing),
        );
      }
    }
    const connectedComposio = mergeConnectedPlugins(composioRows, liveSlugs);
    connectedPlugins = selectRunConnections(
      storedConnections,
      connectedComposio.map((connection) => connection.provider),
    );
  }
  const context = {
    operationId: runId,
    traceId: runId,
    spaceId: run.spaceId,
    userId: run.userId,
    botId: bot.id,
    runId,
    screenLeaseId: screenLeaseIdForRun(computerLease, runId, fence),
    signal: AbortSignal.any([runAbortController.signal, toolAbortController.signal]),
    ...connectedContext(connectedPlugins),
  };
  const memoryScope = configuredMemory
    ? effectiveMemoryScope(bot.memoryScope, configuredMemory.defaultScope)
    : null;
  // A member's private chat sends nothing to the Space's outside memory connection.
  const semanticMemory: SemanticMemoryProvider | null = privateMemberUserId
    ? null
    : (configuredMemory?.provider ?? null);

  await deps.events.append({
    spaceId: run.spaceId,
    threadId: thread.id,
    botId: bot.id,
    type: "run.started",
    runId,
    payload: {
      trigger: run.trigger,
      runCreatedAt: run.createdAt?.toISOString(),
      // Whose cards a viewer may answer while the run runs, before the next snapshot.
      userId: run.userId,
      routineId: run.routineId,
      ...(run.routine ? { routineName: run.routine.name } : {}),
    },
  });

  // A question a tool asked in an earlier attempt lost its call with that attempt's process.
  if (hold.fence !== 1 || hold.current.startedAt != null)
    await bestEffort(
      "tool questions",
      expireRunToolQuestions(
        deps.prisma,
        { id: runId, spaceId: run.spaceId },
        async (threadId, seq) => {
          await deps.events.notify(threadId, seq);
          // The attempt's own run signal went out before this card closed.
          await deps.events.publishSpaceChange?.(run.spaceId, "runs");
        },
      ),
    );

  const connector = run.trigger === "created" || nonOwnerAppsHidden ? undefined : deps.connector;
  // Pinned watches call discoverTools directly without mcpDiscovery; saved routine scripts
  // persist their deferred connector tool bindings alongside the script.
  const mcpDiscovery = parts.records.checkpointNeedsDirectTools ? "resume" : "deferred";
  const discoveredPromise = connector
    ? parts.timing.measure("connector_discovery", () =>
        connector.discoverTools({
          ...context,
          mcpDiscovery,
        }),
      )
    : Promise.resolve([]);
  // Awaited steps later: if one before it throws, a rejection here would stop the process.
  void bestEffort("tool discovery", discoveredPromise);
  // A connection that cannot be read now leaves the cloud-agent tools out of this turn only.
  const cloudAgentPromise = nonOwnerMessagingRun
    ? Promise.resolve([])
    : parts.timing
        .measure("cloud_agents", () =>
          cloudAgentsForActor(executorDeps, {
            spaceId: run.spaceId,
            userId: run.userId,
            botIds: [bot.id],
          }),
        )
        .catch(() => []);
  return {
    runAbortController,
    toolAbortController,
    connectedPlugins,
    context,
    memoryScope,
    semanticMemory,
    discoveredPromise,
    cloudAgentPromise,
    deferredDiscovery: mcpDiscovery === "deferred",
  };
}

export type ConnectedRun = Awaited<ReturnType<typeof connectRun>>;

export type PreloadedRunMetadata = {
  hasMessagingIdentity: boolean;
  emailName: { name: string } | null;
  teammates: Array<{ id: string; name: string; description: string }>;
  otherGroups: Array<{ id: string }>;
  runningSubagents: Awaited<ReturnType<typeof runningHelpers>> | undefined;
};

export function loadRunTeammates(
  prisma: RunHold["deps"]["prisma"],
  spaceId: string,
  bot: { id: string; access: string },
  groupId: string | null | undefined,
) {
  // Restricted bots can neither send nor receive bot messages.
  return groupId || bot.access === "selected"
    ? Promise.resolve([])
    : prisma.bot.findMany({
        where: {
          spaceId,
          archivedAt: null,
          id: { not: bot.id },
          access: { not: "selected" },
          thread: { isNot: null },
        },
        select: { id: true, name: true, description: true },
        orderBy: { createdAt: "asc" },
        take: BOT_DIRECTORY_LIMIT,
      });
}

export function loadRunOtherGroups(
  prisma: RunHold["deps"]["prisma"],
  spaceId: string,
  botId: string,
  groupId: string | null | undefined,
) {
  return prisma.chatGroup.findMany({
    where: {
      spaceId,
      archivedAt: null,
      thread: { isNot: null },
      members: { some: { botId } },
      ...(groupId ? { id: { not: groupId } } : {}),
    },
    select: { id: true },
    take: 1,
  });
}

export async function preloadRunMetadata(
  hold: RunHold,
  records: RunRecords,
): Promise<PreloadedRunMetadata> {
  const { deps, run } = hold;
  const { bot, conversationThread, privateMemberUserId, thread } = records;
  const [hasMessagingIdentity, emailName, teammates, otherGroups, runningSubagents] =
    await Promise.all([
      deps.messaging?.hasIdentity(bot, privateMemberUserId) ?? false,
      deps.inboundEmailDomain
        ? deps.prisma.botEmailAddress.findUnique({
            where: { botId: bot.id },
            select: { name: true },
          })
        : null,
      loadRunTeammates(deps.prisma, run.spaceId, bot, conversationThread.groupId),
      loadRunOtherGroups(deps.prisma, run.spaceId, bot.id, conversationThread.groupId),
      helperToolAllowed("stop_subagent", run.trigger) && !records.nonOwnerChatRun
        ? bestEffort(
            "load running subagents",
            runningHelpers(deps.prisma, { threadId: thread.id, botId: run.botId }),
          )
        : Promise.resolve(undefined),
    ]);
  return { hasMessagingIdentity, emailName, teammates, otherGroups, runningSubagents };
}

async function loadRunSourceMessage({ deps, run }: RunHold) {
  const sourceMessage =
    (run.trigger === "user" || run.trigger === "follow_up") && run.sourceMessageId
      ? await deps.prisma.message.findUnique({
          where: { id: run.sourceMessageId },
          select: {
            id: true,
            nativeCalendarDeviceDigest: true,
            clientNonce: true,
            role: true,
            blocks: true,
            replyQuotes: true,
            threadId: true,
          },
        })
      : null;
  return sourceMessage;
}
