import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { meetingSummaryInstruction, recordedSpeech } from "@rakazo/contracts";
import {
  expandSkillReferencesInPrompt,
  formatSkillRunPrompt,
  formatSkillsCatalogInstruction,
  HELPER_RESULT_TRIGGER,
  isLiveCallClientNonce,
  promptInvokesSkill,
  redactSecrets,
  renderBotDirectory,
} from "@rakazo/core";
import { readRoutineItems } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { loadBotGroupDirectory } from "../../bots/group-handoff.js";
import { parsePlaybook } from "../../bots/teaching-session.js";
import type { RunMediaSources } from "../../media/media-sources.js";
import { shownRecalledMemory } from "../../memory/recalled-memory.js";
import { firstRoutineOfferOpen } from "../../routines/first-routine-offer.js";
import { FIRST_ROUTINE_OFFER_NOTE } from "../../routines/first-routine-offer.prompt.js";
import { routineItemsPrompt } from "../../routines/items/routine-items.prompt.js";
import { ROUTINE_ITEMS_TOOL } from "../../routines/items/routine-items.tool-definition.js";
import { routineEnded } from "../../routines/routine-end.js";
import { lateRoutineRunInstruction } from "../../routines/routine-lateness.prompt.js";
import { routineRunInstruction } from "../../routines/routine-run.prompt.js";
import {
  formatCompactedSummary,
  formatRecalledMemory,
} from "../../runtime/context/history-compaction.prompt.js";
import { inferScript } from "../../runtime/scripted-runtime.js";
import { pdfTextInstruction } from "../../storage/thread-artifacts.prompt.js";
import { backgroundHelpersAllowed } from "../../tasks/background-helpers.js";
import { runningHelpersPrompt } from "../../tasks/background-helpers.prompt.js";
import { runningHelpers } from "../../tasks/running-helpers.js";
import { partitionTools } from "../../tools/builtin-tool-bridge.js";
import type { FleetRun } from "../../tools/fleet-tools.js";
import { builtinAgentSkillRecords } from "../../tools/skill-tools.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { buildApprovalContinuation } from "../lifecycle/run-effects.js";
import { createReplyState } from "../lifecycle/run-progress.js";
import { approvalRuleCallArgs, SUGGEST_APPROVAL_RULE } from "../tools/run-tools-approval-rules.js";
import { offlineUserComputerCalls } from "../tools/run-tools-user-computer.js";
import { withPromptImages } from "../turn/run-turn-images.js";
import { missingTurnImagesInstruction } from "../turn/run-turn-images.prompt.js";
import type { AssemblyTiming } from "./assembly-timing.js";
import { checkpointAnswerHistory } from "./checkpoint-answer-history.js";
import { formatCurrentTimeInstruction, unknownTimeZoneInstruction } from "./current-time.prompt.js";
import { loadReplyContext } from "./reply-context.js";
import type {
  PreparedRunComputer,
  RunCapabilities,
  SelectedRunTools,
  StartedTurnModel,
} from "./run-assembly-capabilities.js";
import type { ThreadHistory, TurnContext } from "./run-assembly-history.js";
import type { ConnectedRun, RunRecords, SavedTurn } from "./run-assembly-records.js";
import { isFreshChat } from "./run-assembly-records.js";
import type { ComputerInstructions } from "./run-computer-instructions.js";
import type { RunContext, RunState } from "./run-context.js";
import {
  restoreTurnCheckpointEffects,
  resumingCheckpointCalls,
  seedIntroEffectOccurrences,
} from "./run-context.js";
import {
  connectedPluginsInstruction,
  conversationReplyPrompt,
  taughtSkillsInstruction,
  userComputerTurnInstruction,
  VOICE_CALL_RESULT_INSTRUCTION,
  voiceCallInstruction,
} from "./run-instructions.prompt.js";
import { loadSharedSpaceNote } from "./shared-space-note.js";

export async function createRunContext(
  services: RunExecutorServices,
  hold: RunHold,
  parts: {
    saved: SavedTurn;
    records: RunRecords;
    connected: ConnectedRun;
    thread: ThreadHistory;
    turnContext: TurnContext;
    model: StartedTurnModel;
    computer: PreparedRunComputer;
    capabilities: RunCapabilities;
    tools: SelectedRunTools;
    computerInstructions: ComputerInstructions;
    meetingChat: boolean;
    media: RunMediaSources;
  },
) {
  const { web, mediaGeneration, paidServices, credentialProxy, browser } = services;
  const {
    deps,
    run,
    runId,
    workerId,
    fence,
    attempt,
    lease,
    computerUse,
    runningHelpers,
    settleHelpers,
    stopHeartbeatAfterCompletion,
    pauseComputerLeaseRenewal,
    secrets: runSecrets,
  } = hold;
  const { heldForTakeover, takeoverResume } = hold.takeover;
  const { introEffects, storedTurnCheckpoint } = parts.saved;
  const effects = { counts: new Map<string, number>(), consumedIds: new Set<string>() };
  seedIntroEffectOccurrences(effects, runId, introEffects);
  const {
    bot,
    channelId,
    nonOwnerChatRun,
    peerMessage,
    privateMemberUserId,
    task,
    thread,
    conversationThread,
  } = parts.records;
  const { historySearchBeforeSeq } = parts.thread;
  const { connectedPlugins, context, memoryScope, runAbortController, semanticMemory } =
    parts.connected;
  const { allowSilentEmptyRun, emptyResponseText, groupReplyOptional } = parts.turnContext;
  const { scripted } = parts.model;
  const {
    computerAvailable,
    computerKind,
    computerMode,
    earlierFiles,
    getRunComputer,
    graphical,
    modelSeesImages,
    runComputer,
    storedComputer,
    workspaceCheckpoint,
  } = parts.computer;
  if (parts.saved.pendingWorkspaceSave)
    workspaceCheckpoint.resume(parts.saved.pendingWorkspaceSave);
  const {
    acceptsImages,
    callClientNonceForRun,
    callEndRun,
    cloudAgent,
    disabledBuiltinTools,
    graphicalToolsAllowed,
    ownerStartedRun,
    pageBrowserAllowed,
    replyMode,
    userComputerOwnerId,
    voiceCall,
  } = parts.capabilities;
  const {
    approvedEffectReplays,
    connectorTools,
    initiallyTainted,
    myChatsAllowed,
    initialOutsideText,
    searchResultUrls,
    strategicBuiltins,
    tools,
    trustLoaders,
  } = parts.tools;
  const { hostEnvironment } = parts.computerInstructions;
  const reply = await createReplyState(deps, run, runSecrets, isFreshChat(hold));
  const script = scripted ? inferScript(task.prompt, takeoverResume?.checkpoint) : undefined;
  const state: RunState = {
    lease,
    computerUse,
    runningHelpers,
    reply,
    approval: { pausePending: false, request: undefined },
    effects: {
      ...effects,
      freshChat: isFreshChat(hold),
      occurrences: [],
      restoredPending: undefined,
      pendingTurnCheckpoints: new Map(),
      storedTurnCheckpoint,
    },
    screen: {
      lastFrameId: undefined,
      unchangedVisualStreak: { count: 0 },
      turn: { controlFence: undefined, mustLook: false },
    },
    toolCallStreak: { key: undefined, count: 0 },
    overLimitActionCalls: 0,
    toolResults: new Map(),
    tainted: initiallyTainted,
    taintedBeyondOwnComputer: initiallyTainted,
    outsideText: initialOutsideText,
    // A resumed turn replaces this with the baseline its saved prompt was built from.
    ownInstructionsBaseline: bot.instructions ?? "",
    earlierAttempt: undefined,
    walletHosts: new Set(),
    vaultUses: new Set(),
    handedOff: false,
    terminalCheckpointComplete: false,
  };
  /** Fleet tools take every scope from the run, never from arguments. */
  const fleetRun: FleetRun = {
    spaceId: run.spaceId,
    userId: run.userId,
    botId: bot.id,
    groupId: conversationThread.groupId ?? null,
    threadId: conversationThread.id,
    runId,
  };

  const ctx: RunContext = {
    deps,
    providers: {
      web,
      mediaGeneration,
      media: parts.media,
      paidServices,
      credentialProxy,
      browser,
      cloudAgent,
    },
    run,
    runId,
    workerId,
    fence,
    attempt,
    bot,
    thread,
    privateMemberUserId,
    // Ordinary call review sees the same permitted expansion as the model.
    // Trust loaders continue to use the owner's original words.
    task:
      parts.turnContext.routinePrompt === undefined
        ? task
        : { ...task, prompt: parts.turnContext.routinePrompt },
    context,
    abortController: runAbortController,
    toolAbortController: parts.connected.toolAbortController,
    runtimeAbortController: new AbortController(),
    fleetRun,
    secrets: runSecrets,
    source: {
      ownerStartedRun,
      meetingChat: parts.meetingChat,
      messagingChannelRun: nonOwnerChatRun,
      channelId,
      historySearchBeforeSeq,
      inboundDelivery: parts.records.inboundDelivery,
      firstSiblingSeq: parts.records.firstSiblingSeq,
      conversationThreadId: conversationThread.id,
      myChatsAllowed,
      voiceCall,
      callEndRun,
      callClientNonce: callClientNonceForRun,
      peerMessage,
      userComputerOwner: userComputerOwnerId,
      ownerComputerRoutine: parts.records.ownerComputerRoutine,
      deferredDiscovery: parts.connected.deferredDiscovery,
    },
    computer: {
      stored: storedComputer,
      kind: computerKind,
      mode: computerMode,
      get lease() {
        return hold.computerLease;
      },
      lazy: runComputer,
      get: getRunComputer,
      copyEarlierFiles: earlierFiles.add,
      checkpoint: workspaceCheckpoint,
      hostEnvironment,
      available: computerAvailable,
      graphical,
      graphicalToolsAllowed,
      pageBrowserAllowed,
      acceptsImages,
      modelSeesImages,
      heldForTakeover,
    },
    tools: {
      offered: tools,
      builtins: strategicBuiltins,
      connector: connectorTools,
      disabled: disabledBuiltinTools,
      connectedPlugins,
      approvedReplays: approvedEffectReplays,
      routineItems: tools.some(({ name }) => name === ROUTINE_ITEMS_TOOL)
        ? parts.records.routineItems
        : undefined,
    },
    trust: { ...trustLoaders, searchResultUrls },
    collectionsEnabled: parts.records.collectionsEnabled,
    memory: {
      native: parts.turnContext.nativeMemoryEnabled,
      semantic: parts.turnContext.semanticMemoryEnabled ? semanticMemory : null,
      scope: memoryScope,
    },
    scripted,
    script,
    allowSilentEmptyRun,
    groupReplyOptional,
    emptyResponseText,
    replyMode,
    state,
    settleRunningHelpers: settleHelpers,
    stopHeartbeatAfterCompletion,
    pauseComputerLeaseRenewal,
  };
  return ctx;
}

export async function loadPromptHistory(
  hold: RunHold,
  parts: {
    timing: AssemblyTiming;
    saved: SavedTurn;
    records: RunRecords;
    connected: ConnectedRun;
    thread: ThreadHistory;
    turnContext: TurnContext;
    model: StartedTurnModel;
    computer: PreparedRunComputer;
  },
) {
  const { deps, run } = hold;
  const { turnCheckpoint } = parts.saved;
  const { context } = parts.connected;
  const { speakers } = parts.thread;
  const { currentTurnImages, currentTurnMessage, history, historyMessages } = parts.turnContext;
  const { resolved } = parts.model;
  const { modelSeesImages } = parts.computer;
  const { timing } = parts;
  const resumeHistory = turnCheckpoint
    ? await timing.measure("prompt_checkpoint", () =>
        checkpointAnswerHistory(
          deps.prisma,
          run,
          history,
          parts.thread.messages,
          Boolean(speakers),
        ),
      )
    : undefined;
  const replayHistory = resumeHistory?.history ?? history;
  // Keep markers in text-only prompts so the provider can accept the follow-up.
  const historyWithImages = modelSeesImages
    ? await withPromptImages(
        deps,
        replayHistory,
        historyMessages,
        context,
        {
          skipMessageId: currentTurnMessage?.id,
          maxImages:
            resolved.maxImagesPerPrompt === undefined
              ? undefined
              : Math.max(0, resolved.maxImagesPerPrompt - (currentTurnImages?.length ?? 0)),
        },
        timing,
      )
    : replayHistory;
  return { resumeHistory, historyWithImages };
}

type LoadedPromptHistory = Awaited<ReturnType<typeof loadPromptHistory>>;

export async function buildTurnPrompt(
  hold: RunHold,
  parts: {
    timing: AssemblyTiming;
    saved: SavedTurn;
    records: RunRecords;
    connected: ConnectedRun;
    thread: ThreadHistory;
    turnContext: TurnContext;
    model: StartedTurnModel;
    computer: PreparedRunComputer;
    capabilities: RunCapabilities;
    tools: SelectedRunTools;
    ctx: RunContext;
    preloaded?: { runningSubagents?: Awaited<ReturnType<typeof runningHelpers>> };
    promptHistory?: Promise<LoadedPromptHistory>;
    meetingContext?: string;
  },
) {
  const { deps, run, current, executionStartedAt, firstLateSince, secrets: runSecrets } = hold;
  const { takeoverResume } = hold.takeover;
  const { checkpointModelResolver, savedComputerMode } = parts.saved;
  let { turnCheckpoint } = parts.saved;
  const { agentSkills, nonOwnerChatRun, savedSkills, task, thread, conversationThread } =
    parts.records;
  const { connectedPlugins } = parts.connected;
  const { compactedHistory, people, speakers } = parts.thread;
  const {
    currentTurnImages,
    currentTurnMessage,
    history,
    historyMessages,
    recalledMemories,
    turnBlocks,
  } = parts.turnContext;
  const { runModelId, runModelProvider } = parts.model;
  const { attachedFilesPrompt } = parts.computer;
  const {
    callClientNonceForRun,
    callEndRun,
    disabledBuiltinTools,
    ownerStartedRun,
    userComputerConnected,
    userComputerOwnerId,
    voiceCall,
  } = parts.capabilities;
  const { approvedEffects, tools } = parts.tools;
  const { ctx } = parts;
  const pluginLine = connectedPluginsInstruction(connectedPlugins);
  const runSavedSkills = nonOwnerChatRun ? [] : savedSkills;
  const runAgentSkills = nonOwnerChatRun ? builtinAgentSkillRecords() : agentSkills;
  const taughtSkillIndex = runSavedSkills.slice(0, 20);
  const taughtSkillsLine = taughtSkillsInstruction(
    taughtSkillIndex.map((skill) => ({
      name: skill.name || skill.goal.slice(0, 80),
      whenToUse: parsePlaybook(skill.playbook).whenToUse || skill.goal,
    })),
  );
  const agentSkillsLine = formatSkillsCatalogInstruction(runAgentSkills);
  const missingImagesInstruction = missingTurnImagesInstruction(turnBlocks, currentTurnImages);
  const { routinePrompt } = parts.turnContext;
  const input = [
    routinePrompt === undefined && recordedSpeech(task.prompt) !== undefined
      ? meetingSummaryInstruction
      : undefined,
    routinePrompt ?? task.prompt,
    attachedFilesPrompt,
    pdfTextInstruction(parts.computer.currentTurnFiles, tools),
    missingImagesInstruction,
  ]
    .filter(Boolean)
    .join("\n\n");
  const taskPrompt =
    routinePrompt === undefined
      ? expandSkillReferencesInPrompt(input, runAgentSkills, "chat")
      : input;
  const invokedSkill =
    !task.routinePromptSnapshot &&
    runSavedSkills.find(
      (skill) =>
        // Taught skills are the space's. Only a person's own message may pull in one someone
        // else taught; any other run, a routine included, follows only those its own person taught.
        ((ownerStartedRun && run.trigger !== "routine") || skill.userId === run.userId) &&
        promptInvokesSkill(
          parts.records.routineInstructions ?? taskPrompt,
          skill.name || skill.goal,
        ),
    );
  const basePrompt = invokedSkill
    ? `${formatSkillRunPrompt(
        invokedSkill.name || invokedSkill.goal.slice(0, 80),
        parsePlaybook(invokedSkill.playbook),
      )}\n\n${taskPrompt}`
    : taskPrompt;
  if (turnCheckpoint) {
    const model = { provider: runModelProvider, id: runModelId };
    // Computer tools are offered by what is paired, so a paused call checks its computer is up.
    const offlineCalls =
      userComputerOwnerId && deps.userDevices
        ? await offlineUserComputerCalls(
            deps.userDevices,
            userComputerOwnerId,
            resumingCheckpointCalls(turnCheckpoint, model),
          )
        : undefined;
    turnCheckpoint = restoreTurnCheckpointEffects(
      ctx,
      turnCheckpoint,
      model,
      savedComputerMode?.mode,
      offlineCalls,
    );
    if (checkpointModelResolver && !turnCheckpoint)
      throw new Error("Pinned computer mode checkpoint cannot be restored");
  }
  const listedTools = partitionTools(tools).listed;
  const approvalContinuation = turnCheckpoint
    ? undefined
    : buildApprovalContinuation(
        approvedEffects.map((effect) =>
          effect.kind === SUGGEST_APPROVAL_RULE
            ? { ...effect, request: approvalRuleCallArgs(effect.request) }
            : effect,
        ),
        (request) => redactSecrets(JSON.stringify(request), runSecrets),
        {
          exposedToolNames: new Set(listedTools.map((tool) => tool.name)),
          exposedTools: listedTools,
        },
      );
  const lateSince = current.lateSince ?? firstLateSince;
  const routineOffer =
    tools.some((tool) => tool.name === "ask_user") &&
    tools.some((tool) => tool.name === "schedule_create")
      ? bestEffort(
          "check the first routine offer",
          firstRoutineOfferOpen(deps, {
            bot: parts.records.bot,
            userId: run.userId,
            trigger: run.trigger,
            ownerStartedRun: parts.capabilities.ownerStartedRun,
          }),
        )
      : undefined;
  const { timing } = parts;
  const [
    { resumeHistory, historyWithImages },
    groupDirectory,
    [replyContextRow, userTimeZone, routine, sharedSpaceNote, subagents, items, offer],
  ] = await Promise.all([
    parts.promptHistory && Boolean(turnCheckpoint) === Boolean(parts.saved.turnCheckpoint)
      ? parts.promptHistory
      : loadPromptHistory(hold, { ...parts, saved: { ...parts.saved, turnCheckpoint } }),
    conversationThread.groupId || !parts.tools.hasOtherGroups
      ? undefined
      : timing.measure("prompt_directory", () => loadBotGroupDirectory(deps.prisma, run)),
    timing.measure("prompt_metadata", () =>
      Promise.all([
        loadReplyContext(
          deps.prisma,
          thread.id,
          run.sourceMessageId,
          run.trigger === "user" ? parts.thread.messages : undefined,
        ),
        parts.records.bot.userId === run.userId
          ? parts.records.ownerTimeZone
          : deps.prisma.user
              .findUnique({
                where: { id: run.userId },
                select: { timezone: true },
              })
              .then(
                (row) => row?.timezone,
                () => undefined,
              ),
        // Daily check-ins share the routine trigger but belong to no routine.
        run.trigger === "routine" && run.routineId
          ? bestEffort(
              "load the routine for its run's prompt",
              deps.prisma.routine.findUnique({
                where: { id: run.routineId },
                select: {
                  name: true,
                  timezone: true,
                  crons: true,
                  watch: true,
                  endsAt: true,
                  active: true,
                  nextRunAt: true,
                },
              }),
            )
          : Promise.resolve(undefined),
        people || parts.records.privateMemberUserId
          ? loadSharedSpaceNote(
              deps.prisma,
              run.spaceId,
              parts.records.privateMemberUserId ?? run.userId,
              Boolean(parts.records.privateMemberUserId),
              !parts.records.computerOff,
            )
          : Promise.resolve(undefined),
        tools.some((tool) => tool.name === "stop_subagent")
          ? parts.preloaded?.runningSubagents !== undefined
            ? Promise.resolve(parts.preloaded.runningSubagents)
            : bestEffort(
                "load running subagents",
                runningHelpers(deps.prisma, { threadId: thread.id, botId: run.botId }),
              )
          : Promise.resolve(undefined),
        parts.ctx.tools.routineItems
          ? bestEffort(
              "load routine item preview",
              readRoutineItems(
                deps.prisma,
                parts.ctx.tools.routineItems,
                deps.now?.() ?? new Date(),
              ),
            )
          : undefined,
        routineOffer,
      ]),
    ),
  ]);
  const runningSubagents = runningHelpersPrompt(subagents ?? []);
  const replyContext = replyContextRow?.note;
  let routineNote: string | undefined;
  let lateRoutineNote: string | undefined;
  if (run.trigger === "routine" && run.routineId) {
    routineNote = routineRunInstruction(
      routine?.name,
      parts.records.historyReach === "recent",
      routine ? routineEnded(routine) : false,
    );
    if (routine && lateSince)
      lateRoutineNote = lateRoutineRunInstruction(lateSince, executionStartedAt, routine.timezone);
  }
  const previous =
    (run.trigger === "user" || run.trigger === "messaging") && !speakers
      ? history.findLast((m) => m.role === "user" && m.id !== currentTurnMessage?.id)
      : undefined;
  const prompt = [
    replyContext,
    parts.meetingContext,
    routineNote,
    run.trigger === "reaction" && replyContext
      ? undefined
      : previous
        ? conversationReplyPrompt(previous.content, basePrompt)
        : basePrompt,
    takeoverResume?.promptNote,
    approvalContinuation,
    // A hang-up turn is read, not heard: no spoken-reply constraint.
    voiceCall && !callEndRun
      ? voiceCallInstruction(
          disabledBuiltinTools,
          isLiveCallClientNonce(callClientNonceForRun) && backgroundHelpersAllowed(run),
        )
      : undefined,
    run.trigger === HELPER_RESULT_TRIGGER &&
    isLiveCallClientNonce(parts.records.origin?.sourceMessage?.clientNonce)
      ? VOICE_CALL_RESULT_INSTRUCTION
      : undefined,
    runningSubagents,
    // Per-turn, not in the system prompt: the timestamp changes every call and would break the cacheable prefix.
    // Tagged so it is never read as part of what the user asked for, such as text to save.
    `<current_time>\n${[
      formatCurrentTimeInstruction(
        deps.now?.() ?? new Date(),
        userTimeZone,
        previousMessageAt(historyMessages, currentTurnMessage?.id),
      ),
      ownerStartedRun && run.trigger !== "routine" && run.trigger !== "helper"
        ? unknownTimeZoneInstruction(userTimeZone)
        : undefined,
    ]
      .filter(Boolean)
      .join(" ")}\n</current_time>`,
    // Per-turn for the same reason: a desktop connecting must not change the cacheable prefix.
    userComputerConnected === undefined
      ? undefined
      : `<user_computer>\n${userComputerTurnInstruction(userComputerConnected)}\n</user_computer>`,
    lateRoutineNote,
    sharedSpaceNote,
    offer ? FIRST_ROUTINE_OFFER_NOTE : undefined,
    parts.ctx.tools.routineItems ? routineItemsPrompt(items ?? []) : undefined,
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
  // Recall changes with each run's request, so it goes after the kept history: placed before
  // it, the history would no longer be a prefix the provider's prompt cache can reuse.
  const recalledContext: AgentRunRequest["history"] = recalledMemories.length
    ? [
        {
          role: "user",
          // Each memory is hidden whole before it is cut; the rest covers ids and entities.
          content: redactSecrets(
            formatRecalledMemory(
              recalledMemories.map((recalled) => shownRecalledMemory(recalled, runSecrets)),
            ),
            runSecrets,
          ),
        },
      ]
    : [];
  const runtimeHistory = [...historicalContext, ...historyWithImages, ...recalledContext];
  const botDirectory =
    [renderBotDirectory(parts.tools.teammates, parts.tools.strategicBuiltins), groupDirectory]
      .filter(Boolean)
      .join("\n\n") || undefined;
  return {
    pluginLine,
    taughtSkillsLine,
    agentSkillsLine,
    taskPrompt,
    basePrompt,
    prompt,
    // A provider returning its first hit must not invalidate the system prefix.
    hasHistoricalContext: historicalContext.length > 0 || parts.turnContext.semanticMemoryEnabled,
    runtimeHistory,
    resumeHistoryMessageIds: resumeHistory?.representedMessageIds,
    resumeAnswerReplyContexts: resumeHistory?.answerReplyContexts,
    botDirectory,
    turnCheckpoint,
    routineNextRunAt: routine?.active ? (routine.nextRunAt ?? undefined) : undefined,
  };
}

/** When the newest message other than this turn's was sent, read before compaction drops it. */
export function previousMessageAt(
  messages: ReadonlyArray<{ id: string; createdAt?: Date | null }>,
  currentId: string | undefined,
): Date | undefined {
  let latest: Date | undefined;
  for (const message of messages) {
    if (message.id === currentId || !message.createdAt) continue;
    if (!latest || message.createdAt > latest) latest = message.createdAt;
  }
  return latest;
}
