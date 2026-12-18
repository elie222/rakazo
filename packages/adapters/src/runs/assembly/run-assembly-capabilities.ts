import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { APP_USAGE_TODAY, disabledBuiltinToolSet } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  chatAppConnectNote,
  containsMeetingTranscript,
  HELPER_RESULT_TRIGGER,
  isAppConnectionFollowUp,
  isCallClientNonce,
  isOwnerStartedRun,
  messagingChannelPrivacyBlock,
  messagingDmSurfaceNote,
  nonOwnerChatPrivacyBlock,
} from "@rakazo/core";
import {
  hasActiveComputerControl,
  mayBeChannelMessage,
  mayCreateBots,
  PrivateChatComputerOffError,
  parseComputerMode,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { createApprovedEffectReplayQueue } from "../../approvals/approval-effect.js";
import { appendOutsideText, taskPromptIsOutside } from "../../approvals/review-target-sources.js";
import { loadGroupContext } from "../../bots/group-handoff.js";
import { USER_CLOUD_AGENT_KEY_PREFIX } from "../../cloud-agents/cloud-agent-factory.js";
import { cloudAgentAccess } from "../../cloud-agents/cloud-agent-service.js";
import { recordComputerDisk } from "../../computers/computer-disk.js";
import { routineSleepNotAfter, scheduleComputerSleep } from "../../computers/computer-idle.js";
import {
  provisionComputer,
  screenLeaseIdForRun,
  toComputerRef,
  waitForRunComputerLease,
} from "../../computers/computer-lifecycle.js";
import { resolveComputerRunModel } from "../../computers/computer-model-settings.js";
import { checkpointRunComputerWorkspace } from "../../computers/computer-workspace.js";
import { sandboxKindCapabilities } from "../../computers/sandbox/sandbox-kind-capabilities.js";
import {
  devWorkspaceReadOnlyTools,
  devWorkspaceWriteTools,
} from "../../dev-workspace/dev-workspace.tool-definition.js";
import { grantedPhones } from "../../devices/registry/paired-phones.js";
import { PHONE_APP_USAGE_TOOL } from "../../devices/tools/phone-app-usage.tool-definition.js";
import type { RunMediaSources } from "../../media/media-sources.js";
import { teamChatRunCapabilities } from "../../messaging/team-chat/team-chat-tools.js";
import { approvedModelCreditOffering } from "../../model-credits/offerings.js";
import { resolveDeploymentModel } from "../../models/deployment-model.js";
import {
  memberHoldsUnspentCreditGrant,
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  selectConfiguredModel,
} from "../../models/model-roles.js";
import {
  findConnectedModelCredential,
  PINNED_PROVIDER_NOT_CONNECTED,
  pinnedModelCredentialError,
} from "../../models/model-selection.js";
import { modelAcceptsImageInput } from "../../models/model-vision.js";
import { paymentWalletConnected } from "../../payments/payment-wallets.js";
import { macAppsAvailable } from "../../personal-calendar/native-calendar.js";
import { phoneCallToolAccess } from "../../phone-calls/phone-call-tool-access.js";
import { backOffRoutineAfterAccountError } from "../../routines/routine-backoff.js";
import { pauseRoutineAfterRepeatedFailures } from "../../routines/routine-failure-pause.js";
import { routineComputerFingerprint } from "../../routines/routine-owner-computer.js";
import {
  ROUTINE_APP_DATA_NOTE,
  ROUTINE_MCP_EVENT_NOTE_START,
  ROUTINE_RESTOCK_NOTE_START,
} from "../../routines/routine-watch.prompt.js";
import { filterStrategicInitiativeTools } from "../../routines/strategic-initiative.js";
import {
  createEarlierFileQueue,
  listCurrentTurnFiles,
  listRecentThreadFiles,
  materializeCurrentTurnFiles,
  materializeEarlierFiles,
  materializeRecentThreadFiles,
} from "../../storage/thread-artifacts.js";
import {
  currentTurnFilesInstruction,
  recentThreadFilesInstruction,
} from "../../storage/thread-artifacts.prompt.js";
import { backgroundHelpersAllowed } from "../../tasks/background-helpers.js";
import { TASK_CATALOG_GUIDANCE } from "../../tasks/task-catalog.prompt.js";
import { agentConnectionTools } from "../../tools/builtin.tool-definition.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { APPROVED_EFFECT_REPLAY_ORDER } from "../lifecycle/run-effects.js";
import { createRunWorkspaceCheckpoint, failRunBeforeTurn } from "../lifecycle/run-lifecycle.js";
import {
  BUILTIN_AGENT_TOOL_NAMES,
  devSandboxAvailability,
  dispatchToolName,
  offersAgentConnectionTools,
  selectBuiltinToolsForRun,
  unavailableBuiltinToolReasons,
} from "../tools/run-tool-selection.js";
import { historyMyChatsAllowed } from "../tools/run-tools-memory.js";
import type { UserComputerState } from "../tools/run-tools-user-computer.js";
import {
  hasScreenControl,
  USER_COMPUTER_SHELL_TOOL,
  userComputerOwner,
} from "../tools/run-tools-user-computer.js";
import {
  modelCreditBillingEnabled,
  resolvedModelRunFields,
  runtimeFallbackModel,
} from "../turn/run-model.js";
import { runModelBackups, startRunModel } from "../turn/run-model-start.js";
import { RECENT_TURN_IMAGE_TURNS } from "../turn/run-turn-images.js";
import { refreshTakeoverContinuePlan } from "../turn/takeover-resume.js";
import { historyReplaysOutsideContent, historyToolResults } from "../turn/tool-step-calls.js";
import type { ThreadHistory, TurnContext } from "./run-assembly-history.js";
import type { ConnectedRun, RunRecords, SavedTurn } from "./run-assembly-records.js";
import { loadRunSourceMessage } from "./run-assembly-records.js";
import { runBrowserRouting } from "./run-browser-routing.js";
import { lazyRunComputer } from "./run-computer.js";
import { BOT_DIRECTORY_LIMIT } from "./run-instructions.prompt.js";
import { runReplyMode } from "./run-replies.prompt.js";
import { createRunTrustLoaders } from "./run-trust.js";

/** Undefined when the run cannot start its model: it was failed instead of starting a turn. */
export async function startTurnModel(
  hold: RunHold,
  parts: { saved: SavedTurn; records: RunRecords },
) {
  const { deps, run, runId, workerId, fence, attempt, secrets: runSecrets } = hold;
  const { pinnedTurnFailure, pinnedTurnModels } = parts.saved;
  const { bot, main, modelChoice, modelLocked, lockedTurnError, overrideCredential, settings } =
    parts.records;
  const runDeployment = deps.deploymentModelConfigured ? resolveDeploymentModel() : null;
  const defaults = {
    settings,
    deployment: runDeployment,
    unspentCreditGrant:
      (await modelCreditBillingEnabled(deps)) &&
      (await memberHoldsUnspentCreditGrant(deps.prisma, run)),
  };
  const runtimeFallback = runtimeFallbackModel(deps.runtime);
  const pinError =
    !pinnedTurnModels &&
    (run.modelPinned || modelLocked) &&
    !(
      (await modelCreditBillingEnabled(deps)) &&
      (modelChoice.modelProvider === runDeployment?.provider ||
        (modelChoice.modelProvider &&
          modelChoice.modelId &&
          approvedModelCreditOffering(modelChoice.modelProvider, modelChoice.modelId)))
    )
      ? pinnedModelCredentialError(modelChoice, overrideCredential)
      : undefined;
  const selected = pinnedTurnModels
    ? {
        provider: pinnedTurnModels.main.provider,
        id: pinnedTurnModels.main.id,
        thinkingLevel: pinnedTurnModels.main.thinkingLevel,
        credential: null,
        connectionId: pinnedTurnModels.main.connectionId,
        fixedPersonalConnection: pinnedTurnModels.main.fixedPersonalConnection,
      }
    : selectConfiguredModel({
        override: modelChoice,
        overrideCredential,
        main,
        hostedProvider: (await modelCreditBillingEnabled(deps))
          ? resolveDeploymentModel().provider
          : undefined,
        defaults,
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
    if (failed && run.trigger === "routine" && run.routineId) {
      const ref = { routineId: run.routineId, userId: run.userId };
      if (accountFailure) await backOffRoutineAfterAccountError(deps, ref);
      // The model setup the user chose cannot start, which only they can change.
      await pauseRoutineAfterRepeatedFailures(deps, {
        ...ref,
        spaceId: run.spaceId,
        botId: run.botId,
      });
    }
  };
  if (pinnedTurnFailure || lockedTurnError) {
    await failRunBeforeModel((pinnedTurnFailure ?? lockedTurnError)!, !lockedTurnError);
    return;
  }
  if (pinError) {
    await failRunBeforeModel(pinError, pinError === PINNED_PROVIDER_NOT_CONNECTED);
    return;
  }
  if (
    !pinnedTurnModels &&
    (run.modelPinned || modelLocked) &&
    (selected.provider !== modelChoice.modelProvider || selected.id !== modelChoice.modelId)
  ) {
    await failRunBeforeModel(PINNED_PROVIDER_NOT_CONNECTED, true);
    return;
  }
  const scripted = deps.runtime.describe().capabilities.scripted;
  const registerRunSecrets = (values: string[]) => runSecrets.push(...values);
  const backups = runModelBackups(
    deps,
    { ...run, modelPinned: run.modelPinned || modelLocked },
    defaults,
    scripted,
    registerRunSecrets,
    modelLocked ||
      selected.fixedPersonalConnection ||
      selected.connectionId?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX),
  );
  const started = await startRunModel(
    deps,
    run,
    {
      provider: selectedProvider,
      id: selectedModelId,
      credential: selected.credential,
      connectionId: selected.connectionId,
      fixedPersonalConnection: selected.fixedPersonalConnection,
      adminSettings: settings,
      thinkingLevel: selected.thinkingLevel,
    },
    pinnedTurnModels,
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
  return { scripted, backups, runModelProvider, runModelId, credential, thinkingLevel, resolved };
}

export type StartedTurnModel = NonNullable<Awaited<ReturnType<typeof startTurnModel>>>;

export async function prepareRunComputer(
  hold: RunHold,
  parts: {
    records: RunRecords;
    connected: ConnectedRun;
    turnContext: TurnContext;
    model: StartedTurnModel;
  },
) {
  const { deps, run, runId, computerUse } = hold;
  const { bot, computerOff } = parts.records;
  const { context, runAbortController } = parts.connected;
  const { currentTurnMessage, history, historyMessages, turnBlocks } = parts.turnContext;
  const { resolved, runModelId, runModelProvider } = parts.model;
  if (!bot.computer) throw new Error("Bot has no computer");
  const storedComputer = bot.computer;
  const computerMode = parseComputerMode(storedComputer.scope);
  const prepareBrowserRouting = runBrowserRouting(hold, parts.records, context, computerMode);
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
      if (computerOff) throw new PrivateChatComputerOffError();
      if (!hold.computerLease) {
        hold.computerLease = await waitForRunComputerLease(
          deps.prisma,
          {
            computerId: storedComputer.id,
            botId: bot.id,
            runId,
            workerId: hold.workerId,
            runFence: hold.fence,
          },
          context.signal,
          deps.realtime,
        );
        context.screenLeaseId = screenLeaseIdForRun(hold.computerLease, runId, hold.fence);
      }
      getLogger().info("computer.requested");
      const computer = await provisionComputer(deps, storedComputer.id, context, "bot");
      earlierFiles.computerStarted();
      computerUse.screenRelease = { computer, context, keepWarm: false };
      recordComputerDisk(deps, storedComputer.id, computer, context);
      scheduleComputerSleep(
        deps.jobs,
        storedComputer.id,
        run.trigger === "routine" && computer.started === true ? routineSleepNotAfter() : undefined,
      );
      await prepareBrowserRouting(computer);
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
  const computerAvailable = !computerOff && !sandboxKindCapabilities(computerKind).unavailable;
  const workspaceCheckpoint = createRunWorkspaceCheckpoint(
    async () => {
      // A save would close the browsers on the user who has the screen.
      if (hold.takeover.heldForTakeover) return;
      let computer = runComputer.ready;
      if (!computer && hold.takeover.resumeCheckpoint) {
        // A resumed turn that used no tools still saves the takeover, but never starts a computer.
        const current = await deps.prisma.computer.findUnique({
          where: { id: storedComputer.id },
          select: {
            state: true,
            providerRef: true,
            kind: true,
            homeKey: true,
            controlHolder: true,
            controlLeaseId: true,
            controlLeaseExpiresAt: true,
          },
        });
        // The user may have taken the screen again since answering.
        if (
          current?.state === "running" &&
          current.providerRef &&
          !hasActiveComputerControl(current)
        )
          computer = toComputerRef(current);
      }
      if (!computer) return;
      await checkpointRunComputerWorkspace(deps, storedComputer, computer, context, {
        requireNoUserControl: Boolean(hold.takeover.resumeCheckpoint),
      });
    },
    { id: storedComputer.id, kind: computerKind },
    context.signal,
  );
  const pendingTurnFiles: MessageBlock[][] = computerAvailable ? [turnBlocks ?? []] : [];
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
    if (artifacts && computerAvailable) {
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
    computerAvailable &&
    !sandboxKindCapabilities(computerKind).runsOnUserMachine &&
    deps.sandbox.describe().capabilities.graphical;
  // Gate on the pair written to the run row above; re-deriving it would drop the
  // deployment fallback and gate a vision-capable default as text-only.
  const modelSeesImages = modelAcceptsImageInput(
    runModelProvider,
    runModelId,
    resolved.acceptsImages,
  );
  return {
    storedComputer,
    computerMode,
    earlierFiles,
    runComputer,
    computerKind,
    computerAvailable,
    workspaceCheckpoint,
    pendingTurnFiles,
    getRunComputer,
    currentTurnFiles,
    attachedFilesPrompt,
    graphical,
    modelSeesImages,
  };
}

export type PreparedRunComputer = Awaited<ReturnType<typeof prepareRunComputer>>;

export async function resolveRunCapabilities(
  services: RunExecutorServices,
  hold: RunHold,
  parts: {
    saved: SavedTurn;
    records: RunRecords;
    connected: ConnectedRun;
    thread: ThreadHistory;
    model: StartedTurnModel;
    computer: PreparedRunComputer;
  },
) {
  const { browser } = services;
  const { deps, run, runId } = hold;
  const { pinnedTurnModels, savedComputerMode, resolveCheckpointModel, storedTurnCheckpoint } =
    parts.saved;
  const { bot, messagingChannelRun, nonOwnerChatRun, conversationRun, conversationThread, origin } =
    parts.records;
  const { cloudAgentPromise } = parts.connected;
  const { people } = parts.thread;
  const { credential, resolved, runModelId, runModelProvider, scripted, thinkingLevel } =
    parts.model;
  const { computerAvailable, graphical, modelSeesImages } = parts.computer;
  const groupContext = conversationThread.groupId
    ? await loadGroupContext(
        deps.prisma,
        conversationThread.groupId,
        { id: bot.id, name: bot.name },
        Boolean(people),
      )
    : undefined;
  const chatMember = parts.records.privateMemberUserId;
  const hasMessagingIdentity = (await deps.messaging?.hasIdentity(bot, chatMember)) ?? false;
  const paymentWalletEnabled = deps.paymentWallet
    ? await paymentWalletConnected(
        {
          prisma: deps.prisma,
          secretStore: deps.secretStore,
          jobs: deps.jobs,
          paymentWallet: deps.paymentWallet,
        },
        run.userId,
      )
    : false;
  // Only a turn in the app can carry a request to connect one.
  const chatApps =
    ["user", "follow_up"].includes(conversationRun.trigger) &&
    !messagingChannelRun &&
    !nonOwnerChatRun
      ? [...new Set(deps.messaging?.chatApps?.() ?? [])]
      : [];
  const messagingContext =
    [
      hasMessagingIdentity ? messagingDmSurfaceNote() : null,
      chatApps.length > 0
        ? chatAppConnectNote(chatApps, !bot.disabledBuiltinTools?.includes("connect_app"))
        : null,
      messagingChannelRun
        ? messagingChannelPrivacyBlock()
        : nonOwnerChatRun
          ? nonOwnerChatPrivacyBlock()
          : null,
    ]
      .filter(Boolean)
      .join("\n\n") || undefined;
  if (hold.takeover.heldForTakeover) {
    const held = await deps.prisma.run.findUnique({
      where: { id: runId },
      select: { status: true, checkpoint: true },
    });
    if (held) {
      hold.takeover = refreshTakeoverContinuePlan(hold.takeover, held);
    }
  }
  // Pausing for the takeover saved nothing, so this turn saves the work from before and during it.
  if (hold.takeover.resumeCheckpoint) parts.computer.workspaceCheckpoint.markDirty();
  const { heldForTakeover } = hold.takeover;
  const mainRunModel: AgentRunRequest["model"] = pinnedTurnModels?.main ?? {
    provider: runModelProvider,
    id: runModelId,
    ...(credential ? { connectionId: credential.id } : {}),
    fixedPersonalConnection: resolved.fixedPersonalConnection,
    ...resolvedModelRunFields(resolved, thinkingLevel),
  };
  // Saved identities win on resume, including when the setting was cleared meanwhile.
  const computerModel =
    pinnedTurnModels?.computer ??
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
  const sourceMessage = await loadRunSourceMessage(hold);
  // Calls carry no schema flag: the sending client encodes them in the clientNonce.
  const sourceClientNonce = isAppConnectionFollowUp(run)
    ? null
    : (sourceMessage?.clientNonce ?? null);
  // A follow-up can be queued by a bot (group handoffs); only the user's own counts.
  const ownerStartedRun = isOwnerStartedRun(
    conversationRun.trigger,
    (origin?.sourceMessage ?? sourceMessage)?.role === "user",
    nonOwnerChatRun,
  );
  // A hang-up run has no source message: its own nonce carries the call it closes.
  const callEndRun = run.trigger === "call_end";
  const callClientNonceForRun = callEndRun ? run.clientNonce : sourceClientNonce;
  const voiceCall = callEndRun || isCallClientNonce(sourceClientNonce);
  const acceptsImages =
    deps.runtime.describe().capabilities.scripted ||
    modelSeesImages ||
    Boolean(computerModel || savedComputerMode);
  const graphicalToolsAllowed = graphical && acceptsImages && !heldForTakeover;
  const pageBrowserAllowed = graphical && browser.describe().capabilities.page && !heldForTakeover;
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
    !conversationThread.groupId &&
    !nonOwnerChatRun;
  const userComputerOwnerId = userComputerOwner({
    trigger: conversationRun.trigger,
    sourceRole: (origin?.sourceMessage ?? sourceMessage)?.role,
    messagingChannelRun: nonOwnerChatRun,
    runUserId: run.userId,
    botUserId: bot.userId,
    // Keep the approved run isolated from new skill text even when that match
    // turns the device switch off. The settings view checks the same fingerprint.
    ownerComputerRoutine:
      parts.records.ownerComputerRoutine &&
      routineComputerFingerprint(parts.records.task.prompt, parts.records.agentSkills) !== null,
  });
  let userComputer: UserComputerState;
  let userComputerShell = false;
  let userComputerScreen = false;
  let userComputerConnected: boolean | undefined;
  if (
    userComputerOwnerId &&
    deps.userDevices &&
    !disabledBuiltinTools.has(USER_COMPUTER_SHELL_TOOL)
  ) {
    // Offered by what is paired, never by what is connected now: a desktop connecting or
    // disconnecting would otherwise change the tools and system prompt, the provider's whole
    // cached prefix. Each call checks the connection again, and the turn says whether it is up.
    const computers = await bestEffort(
      "list the user's paired computers",
      deps.userDevices.list(userComputerOwnerId),
    );
    if (computers?.length) {
      userComputerShell = computers.some((computer) => !computer.screenOnly);
      userComputerScreen = computers.some((computer) => hasScreenControl(computer.platform));
      if (userComputerShell || userComputerScreen) {
        userComputer = "paired";
        userComputerConnected = computers.some((computer) => computer.connected);
      }
    } else if (computers) userComputer = "unpaired";
  }
  // Offered by the grant, like a paired computer: each call checks the phone again.
  const phoneAppUsage = Boolean(
    userComputerOwnerId &&
      !disabledBuiltinTools.has(PHONE_APP_USAGE_TOOL) &&
      (
        await bestEffort(
          "list the user's granted phones",
          grantedPhones(deps.prisma, userComputerOwnerId, APP_USAGE_TODAY),
        )
      )?.length,
  );
  const access = cloudAgentAccess(await cloudAgentPromise);
  // Revocation blocks new instructions, but existing owned agents still need cleanup.
  const cloudAgentCleanupEnabled = Boolean(
    !access.cloudAgent &&
      deps.userCloudAgents &&
      (await deps.prisma.cloudAgent
        .findFirst({
          where: {
            spaceId: run.spaceId,
            userId: run.userId,
            providerKey: { startsWith: USER_CLOUD_AGENT_KEY_PREFIX },
          },
          select: { id: true },
        })
        .catch((error: unknown) => {
          getLogger().warn("cloud_agent.cleanup_lookup_failed", { error });
          return null;
        })),
  );
  return {
    groupContext,
    hasMessagingIdentity,
    paymentWalletEnabled,
    messagingContext,
    mainRunModel,
    computerModel,
    sourceMessage,
    ownerStartedRun,
    callEndRun,
    callClientNonceForRun,
    voiceCall,
    acceptsImages,
    computerKind: parts.computer.computerKind,
    computerAvailable,
    graphicalToolsAllowed,
    computerScreenshotAllowed: graphical && !heldForTakeover,
    pageBrowserAllowed,
    disabledBuiltinTools,
    replyMode,
    emailName,
    botEmail,
    emailInbox,
    userComputerOwnerId,
    userComputer,
    userComputerShell,
    userComputerScreen,
    userComputerConnected,
    phoneAppUsage,
    ...access,
    cloudAgentCleanupEnabled,
  };
}

export type RunCapabilities = Awaited<ReturnType<typeof resolveRunCapabilities>>;

export async function selectRunTools(
  services: RunExecutorServices,
  hold: RunHold,
  parts: {
    saved: SavedTurn;
    records: RunRecords;
    connected: ConnectedRun;
    turnContext: TurnContext;
    capabilities: RunCapabilities;
    meetingTranscriptsAvailable?: boolean;
    media: RunMediaSources;
  },
) {
  const { contextStrategy, paidServices, credentialProxy } = services;
  const { deps, run, runId } = hold;
  const { checkpointLoadError, turnCheckpoint } = parts.saved;
  const {
    bot,
    channelId,
    conversationRun,
    nonOwnerChatRun,
    sourceBlocks,
    task,
    conversationThread,
    ticketBoardEnabled,
    calendarEnabled,
    collectionsEnabled,
    unknownChannelSourceId,
    ownerComputerRoutine,
    privateMemberUserId,
  } = parts.records;
  const { connectedPlugins, semanticMemory } = parts.connected;
  const { discovered, groupReplyOptional, history, semanticMemoryEnabled } = parts.turnContext;
  const {
    cloudAgentEnabled,
    cloudAgentCleanupEnabled,
    computerAvailable,
    computerScreenshotAllowed,
    disabledBuiltinTools,
    emailInbox,
    emailName,
    graphicalToolsAllowed,
    hasMessagingIdentity,
    ownerStartedRun,
    pageBrowserAllowed,
    paymentWalletEnabled,
    phoneAppUsage,
    sourceMessage,
    userComputerScreen,
    userComputerShell,
    voiceCall,
  } = parts.capabilities;
  const isDevTaskRun = Boolean(parts.records.devTask);
  const myChatsAllowed = isDevTaskRun
    ? false
    : historyMyChatsAllowed(
        conversationRun,
        parts.records.origin?.sourceMessage ?? sourceMessage,
        nonOwnerChatRun ||
          Boolean(
            channelId ||
              conversationThread.externalConversationId ||
              (sourceMessage && mayBeChannelMessage(sourceMessage)),
          ),
      );
  // Groups use their own roster. Owner-computer routines and dev tasks cannot read or message other bots.
  const teammates =
    conversationThread.groupId || ownerComputerRoutine || isDevTaskRun
      ? []
      : await deps.prisma.bot.findMany({
          where: {
            spaceId: run.spaceId,
            archivedAt: null,
            id: { not: bot.id },
            thread: { isNot: null },
          },
          select: { id: true, name: true, description: true },
          orderBy: { createdAt: "asc" },
          take: BOT_DIRECTORY_LIMIT,
        });
  // Another group the bot belongs to, which post_to_group can post into.
  const otherGroups = isDevTaskRun
    ? []
    : await deps.prisma.chatGroup.findMany({
    where: {
      spaceId: run.spaceId,
      archivedAt: null,
      thread: { isNot: null },
      members: { some: { botId: bot.id } },
      ...(conversationThread.groupId ? { id: { not: conversationThread.groupId } } : {}),
    },
    select: { id: true },
    take: 1,
  });
  const sandbox = computerAvailable
    ? await devSandboxAvailability(deps.sandbox, run.userId, parts.capabilities.computerKind)
    : undefined;
  const devTaskAllowedBuiltins: ReadonlySet<string> = new Set([
    "ask_user",
    "skill_read",
    "read_history",
    "search_history",
    ...(run.trigger === BACKGROUND_HELPER_TRIGGER ? [] : ["run_subagent"]),
  ]);
  const selectedBuiltins = selectBuiltinToolsForRun({
      ticketBoardEnabled,
      macApps: isDevTaskRun
        ? false
        : await macAppsAvailable(deps.prisma, run, sourceMessage?.nativeCalendarDeviceDigest),
      calendarEnabled: isDevTaskRun ? false : calendarEnabled,
      collectionsEnabled: isDevTaskRun ? false : collectionsEnabled,
      ...(isDevTaskRun ? {} : await phoneCallToolAccess(deps, run, parts)),
      historyRetrievalEnabled: contextStrategy !== "current" && !unknownChannelSourceId,
      historyMyChats: myChatsAllowed,
      ownPromptOnly: ownerComputerRoutine,
      routineItemsEnabled: isDevTaskRun ? false : Boolean(parts.records.routineItems),
      meetingTranscriptsAvailable: isDevTaskRun ? false : parts.meetingTranscriptsAvailable,
      teamChatCapabilities: isDevTaskRun
        ? undefined
        : await teamChatRunCapabilities(deps, run, conversationThread),
      memoryArchiveAvailable: isDevTaskRun ? false : parts.turnContext.memoryArchiveAvailable,
      computerAvailable: isDevTaskRun ? false : computerAvailable,
      devSandboxesAvailable: isDevTaskRun ? false : sandbox?.available,
      graphicalToolsAllowed: isDevTaskRun ? false : graphicalToolsAllowed,
      computerScreenshotAllowed:
        !isDevTaskRun &&
        computerScreenshotAllowed &&
        Boolean(deps.artifacts) &&
        !nonOwnerChatRun &&
        !channelId &&
        !conversationThread.externalConversationId,
      pageBrowserAllowed: isDevTaskRun ? false : pageBrowserAllowed,
      groupId: conversationThread.groupId,
      trigger: run.trigger,
      semanticMemoryEnabled: isDevTaskRun ? false : semanticMemoryEnabled,
      semanticMemoryForgets: isDevTaskRun ? false : Boolean(semanticMemory?.forget),
      semanticMemoryReflects: isDevTaskRun ? false : Boolean(semanticMemory?.reflect),
      mediaImagesEnabled: !isDevTaskRun && Boolean(deps.artifacts && parts.media.image),
      mediaVideoEnabled: !isDevTaskRun && Boolean(deps.artifacts && parts.media.video),
      paidServicesEnabled: !isDevTaskRun && Boolean(paidServices),
      credentialProxy: isDevTaskRun ? undefined : credentialProxy?.displayName,
      cloudAgentEnabled: isDevTaskRun ? false : cloudAgentEnabled,
      cloudAgentCleanupEnabled: isDevTaskRun ? false : cloudAgentCleanupEnabled,
      paymentWalletEnabled: isDevTaskRun ? false : paymentWalletEnabled,
      messagingChannelRun: nonOwnerChatRun,
      voiceCall: isDevTaskRun ? false : voiceCall,
      // Every member already got a message that names nobody, so a handoff only repeats it.
      disabledBuiltinTools: groupReplyOptional
        ? [...(bot.disabledBuiltinTools ?? []), "handoff_to_bot"]
        : bot.disabledBuiltinTools,
      fleetManagement: isDevTaskRun ? false : bot.fleetManagement,
      createBotsAllowed: isDevTaskRun ? false : await mayCreateBots(deps.prisma, run),
      hasTeammates: teammates.length > 0,
      onlyRequester:
        teammates.length === 1 && teammates[0]?.id === parts.records.peerMessage?.fromBotId,
      peerIntent: parts.records.peerMessage?.intent,
      hasGroups: otherGroups.length > 0,
      privateChat: Boolean(privateMemberUserId),
      followUpFromUser: sourceMessage?.role === "user",
      userComputer: isDevTaskRun ? false : userComputerShell,
      userComputerScreen: isDevTaskRun ? false : userComputerScreen,
      phoneAppUsage: isDevTaskRun ? false : phoneAppUsage,
      emailInbox: isDevTaskRun ? false : emailInbox,
      emailClaimable:
        !isDevTaskRun && Boolean(deps.inboundEmailDomain) && !emailName && run.userId === bot.userId,
      emailSend: !isDevTaskRun && Boolean(deps.email),
    }).filter(
      (tool) =>
        (tool.name !== "run_subagent" || backgroundHelpersAllowed({ trigger: run.trigger })) &&
        (!isDevTaskRun || devTaskAllowedBuiltins.has(tool.name)),
    );
  const builtins = [
    ...selectedBuiltins,
    ...(isDevTaskRun
      ? [
          ...devWorkspaceReadOnlyTools,
          ...(run.trigger === BACKGROUND_HELPER_TRIGGER ? [] : devWorkspaceWriteTools),
        ]
      : []),
    // Cross-owner agent connections only exist for chat-linked bots. The chat link is its
    // creator's, and a connected agent's messages run as them, so only their runs may
    // open, approve or use one.
    ...(!isDevTaskRun &&
    run.userId === bot.userId &&
    !ownerComputerRoutine &&
    !privateMemberUserId &&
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
  // Connector and MCP results are other services' text, which a routine with its owner's computer
  // or an isolated development task never reads.
  const exposedConnectorTools =
    ownerComputerRoutine || isDevTaskRun
      ? []
      : discovered.flatMap((tool) => {
          const name = dispatchToolName(tool);
          return name ? [{ ...tool, name }] : [];
        });
  const strategicConnectorTools = filterStrategicInitiativeTools(exposedConnectorTools, {
    trigger: run.trigger,
    clientNonce: run.clientNonce,
  });
  const connectorTools = new Map(strategicConnectorTools.map((tool) => [tool.name, tool] as const));
  const trustLoaders = createRunTrustLoaders(deps, {
    run,
    runId,
    botId: bot.id,
    taskPrompt: task.prompt,
    ownerStartedRun,
    messagingChannelRun: nonOwnerChatRun,
    sourceMessage,
    ownerChatMessageBlocks: nonOwnerChatRun ? undefined : sourceBlocks,
    connectedPlugins,
  });
  // Outbound destinations this run may reach without asking. See outboundSiteGate and
  // connectorReadRequiresApproval; approvals from earlier attempts are read back from effects.
  const searchResultUrls = new Set<string>();
  // The task keeps the event, restock or app note from when the run fired, even if the routine
  // changes later. Each carries text from outside: an event's payload, a product page's fields,
  // what an app returned.
  const hasWatchedOutsideInput =
    run.trigger === "routine" &&
    (task.prompt.includes(ROUTINE_MCP_EVENT_NOTE_START) ||
      task.prompt.includes(ROUTINE_RESTOCK_NOTE_START) ||
      task.prompt.includes(ROUTINE_APP_DATA_NOTE));
  const recordedHistory = history.flatMap((entry) =>
    entry.role === "user" && containsMeetingTranscript(entry.content) ? [entry.content] : [],
  );
  const initiallyTainted =
    recordedHistory.length > 0 ||
    containsMeetingTranscript(task.prompt) ||
    run.trigger === BACKGROUND_HELPER_TRIGGER ||
    run.trigger === HELPER_RESULT_TRIGGER ||
    !ownerStartedRun ||
    hasWatchedOutsideInput ||
    Boolean(turnCheckpoint) ||
    Boolean(checkpointLoadError) ||
    historyReplaysOutsideContent(history);
  // What Auto Review checks a call's targets against: a run someone else started carries their
  // words in its task, and replayed history the results earlier turns read.
  const initialOutsideText = [
    ...recordedHistory,
    ...(taskPromptIsOutside(run, ownerStartedRun, task.prompt)
      ? [parts.turnContext.routinePrompt ?? task.prompt]
      : []),
    ...historyToolResults(history),
  ].reduce<string>(appendOutsideText, "");
  // The creation intro only asks what the bot is for (see selectBuiltinToolsForRun),
  // so it gets no connector tools either.
  const tools =
    run.trigger === "created"
      ? strategicBuiltins
      : [...strategicBuiltins, ...strategicConnectorTools];
  // Reasons come from the bot's own settings, not the handoff_to_bot entry added above.
  const unavailableToolReasons = unavailableBuiltinToolReasons(
    {
      groupId: conversationThread.groupId,
      trigger: run.trigger,
      disabledBuiltinTools: bot.disabledBuiltinTools,
      computerAvailable,
      sandboxProviderWithoutConnection:
        ownerStartedRun && !nonOwnerChatRun ? sandbox?.missingProvider : undefined,
    },
    tools,
  );
  const taskCatalogInstruction = tools.some((tool) => tool.name === "task_catalog")
    ? TASK_CATALOG_GUIDANCE
    : undefined;
  const approvedEffects = await deps.prisma.externalEffect.findMany({
    where: { runId, status: "approved" },
    orderBy: APPROVED_EFFECT_REPLAY_ORDER,
    select: { kind: true, request: true, idempotencyKey: true },
  });
  const approvedEffectReplays = createApprovedEffectReplayQueue(approvedEffects);
  return {
    teammates,
    myChatsAllowed,
    strategicBuiltins,
    connectorTools,
    trustLoaders,
    searchResultUrls,
    initiallyTainted,
    initialOutsideText,
    tools,
    unavailableToolReasons,
    taskCatalogInstruction,
    approvedEffects,
    approvedEffectReplays,
  };
}

export type SelectedRunTools = Awaited<ReturnType<typeof selectRunTools>>;
