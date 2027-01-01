import { createHash } from "node:crypto";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { isModelImageBlock, modelRoleConnectionId } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  containsMeetingTranscript,
  isAppConnectionFollowUp,
  isOwnerStartedRun,
  redactSecrets,
} from "@rakazo/core";
import {
  codeModeRecorder,
  isDatabaseUnavailable,
  loadRunTurnCheckpoint,
  recordUsage,
  saveRunTurnCheckpoint,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { includedDecisionModel, passConfidenceFloor } from "../../approvals/decision-models.js";
import { buildAgentMemoryPrompt } from "../../memory/memory-context.prompt.js";
import { nativeLiveMemory } from "../../memory/native-live-memory.js";
import { prepareRoutineScript } from "../../routines/routine-script.js";
import {
  isPersonalCheckIn,
  isStrategicInitiativeRun,
} from "../../routines/strategic-initiative.js";
import { personSpeaker } from "../../runtime/context/history-speakers.js";
import { turnMediaLoader } from "../../storage/thread-artifacts.js";
import { backgroundHelpersAllowed, HELPER_RUN_LIMITS } from "../../tasks/background-helpers.js";
import { builtinAgentTools } from "../../tools/builtin.tool-definition.js";
import { promptVersion } from "../assembly/prompt-version.js";
import { snapshotReply } from "../assembly/reply-snapshot.js";
import type { AssembledTurn } from "../assembly/run-assembly.js";
import { handbackSaveTarget } from "../assembly/run-computer.js";
import type { RunContext } from "../assembly/run-context.js";
import { recordOutsideText, saveTurnCheckpoint } from "../assembly/run-context.js";
import {
  botEmailInstruction,
  currentTurnDataPrompt,
  runIdentityInstruction,
  splitUserTurnInstructions,
} from "../assembly/run-instructions.prompt.js";
import {
  GROUP_UNADDRESSED_REPLY_GUIDANCE,
  runReplyGuidance,
} from "../assembly/run-replies.prompt.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { bindRunShutdown } from "../lifecycle/run-attempt.js";
import { completeRun } from "../lifecycle/run-complete.js";
import { failRun, handoffEndedTurn, requeueRunAfterDatabaseOutage } from "../lifecycle/run-fail.js";
import { searchRunTools } from "../tools/run-tool-search.js";
import {
  COMPUTER_TOOL_NAMES,
  followUpsOffered,
  offeredFleetTools,
} from "../tools/run-tool-selection.js";
import { applyTool } from "../tools/run-tools.js";
import { responseTiming } from "./response-timing.js";
import { consumeRunEvents } from "./run-turn.js";
import { claimRunSteering } from "./run-turn-images.js";
import { appendToolCompletionAudit, toolCompletionOutcome } from "./tool-completion-audit.js";
import { toolResultFingerprint } from "./tool-loop.js";
import { keepToolStepResult } from "./tool-step-calls.js";

export async function runModelTurn(
  services: RunExecutorServices,
  hold: RunHold,
  turn: AssembledTurn,
  dispatch: { dispatchedAt: number; lookupDone: number; claimedAt: number },
) {
  const { deps, runId, workerId, fence } = hold;
  const { checkpointLoadError } = turn.saved;
  const { context } = turn.connected;
  const { resolved } = turn.model;
  const { activeModel } = turn.fallbacks;
  const { ctx } = turn;
  const { state } = turn.ctx;
  const allowFinalSave = () => {
    const checkpoint = ctx.computer.checkpoint;
    if (
      deps.checkpointShutdownSignal &&
      !deps.shutdownSignal?.aborted &&
      state.lease.valid &&
      (checkpoint.hasLocalChanges() || checkpoint.pendingTarget())
    ) {
      bindRunShutdown(hold, deps.checkpointShutdownSignal);
    }
  };
  // The pre-claim run snapshot can still have a null startedAt on the first attempt.
  const source = turn.turnContext.currentTurnMessage;
  const timing = responseTiming(hold.executionStartedAt, {
    ...dispatch,
    sentAt:
      (source && source.id === hold.run.sourceMessageId
        ? source.createdAt?.getTime()
        : undefined) ?? hold.run.createdAt?.getTime(),
  });
  const identity = {
    "run.id": runId,
    ...(isPersonalCheckIn(hold.run) && { "run.proactive": true }),
    "run.attempt_id": hold.attempt.id,
    "run.resumed": hold.current.startedAt != null,
    "run.dispatch_unix_ms": dispatch.dispatchedAt,
    ...activeModel,
  };
  const finish = () => {
    allowFinalSave();
    return completeRun(ctx, timing.mark);
  };
  // Shutdown must not finalize the attempt. The finally block queues the run
  // when this worker still owns it.
  const interruptedByShutdown = async () => {
    if (!deps.shutdownSignal?.aborted) return false;
    if (
      !state.terminalCheckpointComplete &&
      state.lease.valid &&
      ctx.computer.checkpoint.hasLocalChanges()
    )
      await bestEffort("run.save_interrupted_workspace", saveInterruptedWorkspace(ctx));
    return true;
  };
  let versionWrite: Promise<unknown> | undefined;
  try {
    if (checkpointLoadError) throw checkpointLoadError;
    // Consent can be withdrawn while the check waits for its first attempt.
    if (isPersonalCheckIn(hold.run) && !turn.records.personalCheckAllowed) {
      await finish();
      return;
    }
    // Recorded only once setup is done, so a setup failure is not charged to the prompt.
    // A label for comparing releases: failing to record it never fails the run.
    versionWrite = Promise.resolve()
      .then(() =>
        deps.prisma.run.updateMany({
          where: { id: runId, status: "running", leaseOwner: workerId, leaseFence: fence },
          data: { promptVersion: promptVersion() },
        }),
      )
      .catch((error: unknown) => getLogger().warn("run.prompt_version_failed", { error }))
      .finally(() => timing.mark("prompt_version_ready"));
    const request = modelTurnRequest(services, hold, turn);
    request.routineScript = await prepareRoutineScript(ctx, request, turn.prompt.basePrompt);
    request.recordCodeMode = codeModeRecorder(deps.prisma, ctx.run, workerId, fence);
    request.onResponseStage = timing.mark;
    timing.mark("context_ready");
    const runtimeEvents = deps.runtime.run(request, {
      ...context,
      signal: AbortSignal.any([context.signal, ctx.runtimeAbortController.signal]),
    });
    const consumed = await consumeRunEvents(ctx, runtimeEvents);
    timing.mark("runtime_done");
    if (consumed) return;
    if (await interruptedByShutdown()) return;
    await finish();
  } catch (turnError) {
    if (await interruptedByShutdown()) return;
    let caughtError = turnError;
    if (handoffEndedTurn(state, caughtError)) {
      try {
        await finish();
        return;
      } catch (completionError) {
        caughtError = completionError;
      }
    }
    // The drain deadline can expire during the failed turn's save too.
    if (!state.terminalCheckpointComplete && !deps.shutdownSignal?.aborted) {
      allowFinalSave();
      await ctx.computer.checkpoint.flush().catch(() => undefined);
    }
    if (await interruptedByShutdown()) return;
    if (isDatabaseUnavailable(caughtError)) {
      await requeueRunAfterDatabaseOutage(ctx);
      return;
    }
    await failRun(ctx, caughtError, {
      ownCredential: resolved.ownCredential,
      active: activeModel,
    });
  } finally {
    await versionWrite;
    getLogger().info("run.response_timing", {
      ...identity,
      ...timing.finish((fields) =>
        getLogger().info("run.late_checkpoint_timing", { ...identity, ...fields }),
      ),
    });
  }
}

function modelTurnRequest(
  services: RunExecutorServices,
  hold: RunHold,
  turn: AssembledTurn,
): AgentRunRequest {
  const { contextStrategy, resolveConnectedModel } = services;
  const { deps, run, runId, workerId, fence, secrets: runSecrets } = hold;
  const { takeoverResume } = hold.takeover;
  const { checkpointModelResolver } = turn.saved;
  const { agentEnvironmentInstruction, bot, thread } = turn.records;
  const { context } = turn.connected;
  const { people, speakers } = turn.thread;
  const {
    allowSilentEmptyRun,
    currentRunRequiresImageInput,
    currentTurnImages,
    currentTurnMessage,
    emptyResponseText,
    groupReplyOptional,
    memoryDocuments,
    scratchpadContext,
    turnBlocks,
  } = turn.turnContext;
  const { resolved, scripted } = turn.model;
  const { currentTurnFiles, pendingTurnFiles } = turn.computer;
  const {
    botEmail,
    computerModel,
    disabledBuiltinTools,
    emailInbox,
    groupContext,
    mainRunModel,
    messagingContext,
    ownerStartedRun,
    pageBrowserAllowed,
    replyMode,
    sourceMessage,
    userComputer,
  } = turn.capabilities;
  const { strategicBuiltins, taskCatalogInstruction, tools, unavailableToolReasons } = turn.tools;
  const { computerInstruction, workspaceInstruction } = turn.computerInstructions;
  const {
    agentSkillsLine,
    rakazoSkillAvailable,
    botDirectory,
    hasHistoricalContext,
    pluginLine,
    prompt,
    routineNextRunAt,
    runtimeHistory,
    resumeHistoryMessageIds,
    resumeAnswerReplyContexts,
    taskPrompt,
    taughtSkillsLine,
    turnCheckpoint,
  } = turn.prompt;
  const {
    activeModel,
    fallbackKey,
    fallbackModelIds,
    fallbackModelKeys,
    fallbackModels,
    verbatimMcpServers,
  } = turn.fallbacks;
  const { ctx } = turn;
  const { script, state } = turn.ctx;
  const { effects } = turn.ctx.state;
  // The scripted runtime interprets the prompt as fixture commands.
  const currentTurnDataInPrompt = !scripted;
  // Each document is hidden whole before it is cut to fit; the rest covers headings.
  // Memory joins the protected live message, so history trimming cannot make it fit.
  const personalCheck = isPersonalCheckIn(run);
  const memoryText = buildAgentMemoryPrompt(
    memoryDocuments,
    personalCheck ? 8 * 1024 : undefined,
    (content) => redactSecrets(content, runSecrets),
    taskPrompt,
  ).text;
  const redactedMemoryContext = memoryText ? redactSecrets(memoryText, runSecrets) : undefined;
  const decisionDescriptor =
    turn.turnContext.useNativeLiveMemory && activeModel["model.provider"] !== "local"
      ? includedDecisionModel()
      : undefined;
  const decisionApiKey = decisionDescriptor?.deploymentApiKey(process.env);
  const canUseDecisionModel =
    Boolean(decisionDescriptor && decisionApiKey) &&
    (!resolved.zeroDataRetention || Boolean(decisionDescriptor?.dataRetentionControl));
  const liveMemory =
    turn.turnContext.useNativeLiveMemory && redactedMemoryContext
      ? nativeLiveMemory(
          memoryDocuments,
          redactedMemoryContext,
          runSecrets,
          context.signal,
          taskPrompt,
          canUseDecisionModel && decisionDescriptor && decisionApiKey
            ? {
                provider: decisionDescriptor.create({
                  apiKey: decisionApiKey,
                  ...(resolved.zeroDataRetention ? { zeroDataRetention: true } : {}),
                }),
                model: decisionDescriptor.id,
                minConfidence: passConfidenceFloor(decisionDescriptor.calibration),
                context,
              }
            : undefined,
        )
      : turn.turnContext.liveMemory;
  const redactedScratchpadContext = scratchpadContext
    ? redactSecrets(scratchpadContext, runSecrets)
    : undefined;
  // Keep these snapshots on the live turn. Replayed history comes from stored chat messages.
  const turnData = currentTurnDataInPrompt
    ? currentTurnDataPrompt(redactedMemoryContext, redactedScratchpadContext)
    : undefined;
  return {
    botId: bot.id,
    verbatimMcpServers,
    threadId: thread.id,
    runId,
    userTriggered: run.trigger === "user",
    ...(run.trigger === "user" &&
    !turnCheckpoint &&
    !currentTurnImages?.length &&
    taskPrompt.trim() === "/compact"
      ? { compactSession: true }
      : {}),
    usageOperationKind: run.trigger === BACKGROUND_HELPER_TRIGGER ? "subagent" : "answer",
    routineId: run.routineId,
    // Runtimes replay the original request because the new prompt only announces the connection.
    sourceMessageId: isAppConnectionFollowUp(run) ? null : run.sourceMessageId,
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
    prompt: turnData ? `${prompt}\n\n${turnData}` : prompt,
    ...(speakers &&
    (run.trigger === "user" || (run.trigger === "follow_up" && sourceMessage?.role === "user"))
      ? { promptSpeaker: personSpeaker(people, run.userId) }
      : {}),
    // Keep an explicit executor override, but let the runtime select
    // cache-aware context for connections declaring a cache window.
    contextStrategy: deps.contextStrategy,
    ...(run.trigger === BACKGROUND_HELPER_TRIGGER ? HELPER_RUN_LIMITS : {}),
    ...(personalCheck ? { contextBudgetTokens: 32000, wrapUpAfterToolCalls: 12 } : {}),
    recentRoutineHistory: turn.records.historyReach === "recent",
    ...(shouldUseLongRoutineCache(run.trigger, routineNextRunAt, hold.executionStartedAt)
      ? { preferLongAnthropicCache: true }
      : {}),
    ...(!turn.records.replaysToolHistory &&
    turn.records.historyReach !== "recent" &&
    thread.visibleTurnCacheJson
      ? { visibleTurnCache: thread.visibleTurnCacheJson }
      : {}),
    ...turnInstructions({
      botInstructions: [
        runIdentityInstruction(bot, run.trigger),
        botEmail
          ? botEmailInstruction(botEmail, {
              // Only the tools this bot has: its owner may turn any of them off.
              read: emailInbox && !disabledBuiltinTools.has("read_email"),
              send: emailInbox && Boolean(deps.email) && !disabledBuiltinTools.has("send_email"),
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
      currentTurnDataInPrompt,
      hasHistoricalContext,
      // A background helper is not offered the history tools, so it gets no guidance on them.
      historyRetrievalEnabled:
        contextStrategy !== "current" && tools.some((tool) => tool.name === "search_history"),
      historyMyChats: ctx.source.myChatsAllowed,
      computerInstruction,
      pageBrowserAllowed,
      taskCatalogInstruction,
      workspaceInstruction,
      agentEnvironmentInstruction,
      botDirectory,
      pluginLine,
      agentSkillsLine,
      rakazoSkillAvailable,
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
          : turn.computer.computerAvailable
            ? disabledBuiltinTools
            : new Set([...disabledBuiltinTools, ...COMPUTER_TOOL_NAMES]),
      offeredFleetTools: offeredFleetTools(strategicBuiltins),
      // Check this run's own trigger, not its inherited origin: delegated bot_message and helper
      // runs never offer self-set follow-ups, keeping their shared system prefix cache-stable.
      followUpsOffered: followUpsOffered(
        strategicBuiltins,
        isOwnerStartedRun(
          run.trigger,
          sourceMessage?.role === "user",
          turn.records.nonOwnerChatRun,
        ),
      ),
      backgroundHelpersAllowed: backgroundHelpersAllowed({
        trigger: run.trigger,
      }),
      memoryRecallOffered: tools.some((tool) => tool.name === "recall_memory"),
      userComputer,
    }),
    history: runtimeHistory,
    currentTurnImages,
    loadTurnMedia:
      run.trigger === "user" &&
      ownerStartedRun &&
      !turnCheckpoint &&
      !turn.records.conversationThread.groupId
        ? turnMediaLoader(deps, turnBlocks, context)
        : undefined,
    currentRunRequiresImageInput,
    currentTurnImageFileFallback: Boolean(
      currentTurnImages?.length &&
        currentTurnFiles.length &&
        !turnBlocks?.some((block) => isModelImageBlock(block) && block.imageHandling === "confirm"),
    ),
    tools,
    unavailableToolReasons,
    // The live array: secrets learned later in the run redact too.
    secrets: runSecrets,
    model: mainRunModel,
    computerModel,
    fallbackModels: fallbackModels.map((choice) => ({
      provider: choice.provider,
      id: choice.modelId,
      connectionId: modelRoleConnectionId(choice),
      thinkingLevel: choice.thinkingLevel,
    })),
    resolveFallbackModel:
      checkpointModelResolver || fallbackModelKeys.size
        ? async (provider, modelId, connectionId) => {
            if (checkpointModelResolver?.has(provider, modelId, connectionId))
              return checkpointModelResolver(provider, modelId, connectionId);
            const key = fallbackKey(provider, modelId, connectionId);
            if (!fallbackModelKeys.has(key)) throw new Error("Backup model is not selected");
            return resolveConnectedModel(
              { userId: run.userId, spaceId: run.spaceId },
              provider,
              modelId,
              (values) => runSecrets.push(...values),
              true,
              fallbackModels.find(
                (candidate) =>
                  fallbackKey(
                    candidate.provider,
                    candidate.modelId,
                    modelRoleConnectionId(candidate),
                  ) === key,
              )?.thinkingLevel ?? null,
              connectionId,
            );
          }
        : undefined,
    onModelChange: async (provider, modelId, computerMode) => {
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
      activeModel["model.provider"] = provider;
      activeModel["model.id"] = modelId;
    },
    resumeFromCheckpoint: takeoverResume?.checkpoint,
    turnCheckpoint,
    checkpointSteps: true,
    yieldSignal: deps.stoppingSignal,
    allowQuotaWait:
      run.trigger === "user" &&
      !run.modelPinned &&
      !turn.records.modelLocked &&
      !thread.groupId &&
      !turn.records.composerModelPicker,
    onCheckpoint: async (capture, executionId) => {
      effects.pendingTurnCheckpoints.set(executionId, capture);
    },
    resumeToolResult: {
      historyMessageIds: resumeHistoryMessageIds,
      content: [{ type: "text", text: takeoverResume?.promptNote ?? taskPrompt }],
    },
    script,
    allowSilentEmpty: allowSilentEmptyRun,
    emptyResponseText,
    executeTool: scripted
      ? undefined
      : async (name, args, executionId, route, observer) => {
          try {
            return await applyTool(ctx, name, args, executionId, route, observer);
          } finally {
            await keepTurnForComputerRetry(ctx, executionId);
          }
        },
    searchTools: scripted ? undefined : (request) => searchRunTools(ctx, request),
    resolveModel: scripted
      ? undefined
      : (provider, modelId) =>
          resolveConnectedModel(run, provider, modelId, (values) => runSecrets.push(...values)),
    onTranscript: (transcript) => {
      state.reply.transcript = transcript;
    },
    ...(run.trigger === "user" &&
    !thread.groupId &&
    !thread.sideChatOfMessageId &&
    !thread.externalConversationId
      ? {
          onPromptSuggestionSampler: (sampler: (signal: AbortSignal) => Promise<string | null>) => {
            state.reply.promptSuggestionSampler = sampler;
          },
        }
      : {}),
    ...(!turn.records.replaysToolHistory && turn.records.historyReach !== "recent"
      ? {
          onVisibleTurnCache: (hint: string) => {
            state.reply.visibleTurnCache = hint;
          },
        }
      : {}),
    liveMemory: liveMemory && {
      ...liveMemory,
      take() {
        const note = liveMemory.take();
        if (note) recordOutsideText(ctx, note);
        return note;
      },
    },
    onToolCompleted: (completion) => {
      if (effects.restoredPending?.executionId === completion.executionId)
        effects.restoredPending = undefined;
      if (!completion.paused) effects.pendingTurnCheckpoints.delete(completion.executionId);
      const outcome = toolCompletionOutcome(completion);
      if (outcome) state.reply.toolOutcomes.set(completion.executionId, outcome);
      keepToolStepResult(state.reply, completion, runSecrets);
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
    claimSteering: async (seenIds) => {
      // A handed-off turn suppresses its reply. Leave new messages for a continuation.
      if (state.handedOff) return [];
      const messages = await claimRunSteering(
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
          computerAvailable: turn.computer.computerAvailable,
          computerKind: turn.computer.computerKind,
          resumeAnswerReplyContexts,
        },
      );
      for (const message of messages) {
        if (containsMeetingTranscript(message.text)) recordOutsideText(ctx, message.text);
      }
      return messages;
    },
  };
}

/**
 * The computer failed to start, so setup runs the run again. Save the turn as it stood at this
 * call, so the next attempt resumes here instead of asking the model for the whole turn again,
 * whose new wording would repeat what earlier calls already did under new effect keys.
 */
async function keepTurnForComputerRetry(ctx: RunContext, executionId: string) {
  const pending = ctx.state.effects.pendingTurnCheckpoints;
  const capture = pending.get(executionId);
  if (!capture || !ctx.computer.lazy.failed) return;
  // Only the first call to see the failure saves the turn.
  pending.clear();
  await bestEffort(
    "run.computer_failure_checkpoint",
    saveTurnCheckpoint(ctx, capture(), snapshotReply(ctx.state.reply)),
  );
}

// A terminal save can time out without a resumable model step. Preserve any
// existing transcript and never invent one just to carry the disk fingerprint.
async function saveInterruptedWorkspace(ctx: RunContext) {
  const pendingWorkspaceSave = await handbackSaveTarget(ctx);
  if (!pendingWorkspaceSave) return;
  const { deps, run, workerId, fence } = ctx;
  const blob = await loadRunTurnCheckpoint(deps.prisma, run);
  await saveRunTurnCheckpoint(
    deps.prisma,
    run,
    workerId,
    fence,
    blob ? JSON.stringify({ ...JSON.parse(blob), pendingWorkspaceSave }) : { pendingWorkspaceSave },
  );
}

const LONG_ROUTINE_CACHE_MIN_GAP_MS = 5 * 60_000;
const LONG_ROUTINE_CACHE_MAX_GAP_MS = 55 * 60_000;

/** Routines with a 6–55 minute gap miss Anthropic's 5m TTL every time and reliably hit 1h. */
export function shouldUseLongRoutineCache(
  trigger: string,
  nextRunAt: Date | null | undefined,
  now: Date,
): boolean {
  if (trigger !== "routine" || !nextRunAt) return false;
  const gapMs = nextRunAt.getTime() - now.getTime();
  return gapMs > LONG_ROUTINE_CACHE_MIN_GAP_MS && gapMs <= LONG_ROUTINE_CACHE_MAX_GAP_MS;
}

// Keep only fingerprints of the inputs to the changing parts of the system prompt.
function turnInstructions(parts: Parameters<typeof splitUserTurnInstructions>[0]) {
  const sections = {
    identity: parts.botInstructions,
    group: parts.groupContext,
    directory: parts.botDirectory,
    plugins: parts.pluginLine,
    skills: [parts.agentSkillsLine, parts.taughtSkillsLine],
    computer: [
      parts.computerInstruction,
      parts.workspaceInstruction,
      parts.userComputer,
      parts.agentEnvironmentInstruction,
    ],
    messaging: [parts.messagingContext, parts.replyGuidance],
    history: [parts.hasHistoricalContext, parts.historyRetrievalEnabled, parts.historyMyChats],
    capabilities: [
      parts.disabledBuiltinTools ? [...parts.disabledBuiltinTools].sort() : null,
      parts.pageBrowserAllowed,
      parts.taskCatalogInstruction,
      parts.offeredFleetTools,
      parts.followUpsOffered,
      parts.backgroundHelpersAllowed,
      parts.memoryRecallOffered,
      parts.currentTurnDataInPrompt,
    ],
  };
  const { shared, scoped } = splitUserTurnInstructions(parts);
  const sharedText = shared.filter(Boolean).join("\n\n");
  const scopedText = scoped.filter(Boolean).join("\n\n");
  return {
    instructions: [sharedText, scopedText].filter(Boolean).join("\n\n"),
    ...(sharedText && scopedText ? { staticInstructionsLength: sharedText.length } : {}),
    instructionDigests: Object.fromEntries(
      Object.entries(sections).map(([name, value]) => [
        name,
        createHash("sha256")
          .update(JSON.stringify(value ?? null))
          .digest("hex"),
      ]),
    ),
  };
}
