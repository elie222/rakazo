import { createHash } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import type {
  AdapterContext,
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
  AgentSteeringMessage,
  AgentUsage,
  ModelCallObserver,
} from "@rakazo/adapter-kit";
import { ModelAccountError, ModelOutputError, TransientModelError } from "@rakazo/adapter-kit";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { errorMessage, MODEL_IMAGE_INPUT_ERROR, normalizeRunError } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { deliverFinishedShells } from "../../computers/sandbox/shell-command-stream.js";
import { withAutomatedLabels } from "../../messaging/automated-messages.js";
import { withCloudflareAuth } from "../../models/endpoints/cloudflare-ai-gateway.js";
import { turnMedia } from "../../models/endpoints/turn-media.js";
import { CUT_REPLY_CONTINUATION_PROMPT } from "../../runs/assembly/continuation.prompt.js";
import { uniqueToolCallIdStream } from "../../runs/turn/tool-call-ids.js";
import type { ComputerModeCheckpoint, TurnCheckpoint } from "../../runs/turn/turn-checkpoint.js";
import { restoreTurnCheckpoint, serializeTurnCheckpoint } from "../../runs/turn/turn-checkpoint.js";
import { ContextBudgetError } from "../context/context-selection.js";
import { projectReplayedToolResults } from "../context/replayed-tool-results.js";
import type { RuntimeContextDecision } from "../context/runtime-context.js";
import { createRuntimeContextPolicy, withLeadingUser } from "../context/runtime-context.js";
import { turnHistorySignals } from "../context/turn-cache.js";
import type { RejectedProviderRequest } from "../provider-request-shape.js";
import { attachRejectedRequests, rejectedRequestsOf } from "../provider-request-shape.js";
import { withoutThinkingFrom } from "../thinking-signatures.js";
import { estimatePiImageTokens } from "./pi-image-context.js";
import {
  buildTurnCheckpoint,
  isTurnEndingAfterToolBatch,
  serializeCapturedTurnCheckpoint,
} from "./pi-runtime-checkpoint.js";
import { sanitizeError } from "./pi-runtime-errors.js";
import type { FallbackStreamState } from "./pi-runtime-fallback.js";
import { fallbackAwareModelStream } from "./pi-runtime-fallback.js";
import type { RuntimeModelTarget } from "./pi-runtime-models.js";
import {
  cardOutputCeiling,
  modelForCompletion,
  resizeRuntimeTarget,
  resolveRuntimeModel,
  sameModelTarget,
  targetAcceptsImages,
  thinkingLevelFor,
} from "./pi-runtime-models.js";
import { createTurnOutput } from "./pi-runtime-output.js";
import { captureTurnTranscript, captureVisibleHistoryPrefix } from "./pi-runtime-transcript.js";
import { appendLiveMemory, preparePiTurn } from "./pi-runtime-turn.js";
import type { PiSessionRecorder } from "./pi-session.js";
import { PiJsonlSessionRecorder } from "./pi-session.js";
import { conversationSessionId, reliableModelStream } from "./stream/pi-runtime-stream.js";
import { withPiThinkingActivity } from "./stream/pi-thinking-activity.js";
import {
  COMPUTER_MODE_TOOLS,
  computerTarget,
  computerTransitionTool,
  restoreComputerModels,
  restoreTurnModel,
  turnModelSelection,
} from "./tools/pi-runtime-computer-mode.js";
import type { ToolCallBudget, ToolHost } from "./tools/pi-runtime-tools.js";
import {
  createQueue,
  maxToolCallsPerTurn,
  prepareAgentTools,
  releaseToolCallBudget,
  toolCallBudgetFor,
} from "./tools/pi-runtime-tools.js";
import { turnBudget } from "./tools/turn-budget.js";
import type { Upstream } from "./usage/pi-cache-observation.js";
import { cacheObservation } from "./usage/pi-cache-observation.js";
import { effectivePiCacheRetention } from "./usage/pi-cache-retention.js";
import { withPiTelemetry } from "./usage/pi-telemetry.js";
import { observedPiStream } from "./usage/pi-usage.js";

const MAX_REJECTED_REQUESTS = 5;
const running = new Map<string, { controller: AbortController; work: Promise<void> }>();

// Shown as a failed-run error, not an assistant message. Asking the user to
// continue stores that sentence as the reply, and the next "continue" runs
// tools and misses a final answer again.
export { MISSING_TOOL_FINAL_RESPONSE_ERROR } from "@rakazo/core";

export interface PiAgentRuntimeOptions {
  /** Directory where Pi JSONL sessions are written. Omit to disable recording. */
  sessionRoot?: string;
  /** Explicit transport for tests and synthetic wire diagnostics. */
  modelFetch?: typeof globalThis.fetch;
  modelCallObserver?: ModelCallObserver;
  /** Sanitized per-call selection telemetry; never includes prompt or credentials. */
  onContextDecision?: (
    decision: RuntimeContextDecision & {
      runId: string;
      agentId?: string;
      usage: AgentUsage;
    },
  ) => void;
}

export class PiAgentRuntime implements AgentRuntime {
  private readonly sessionRecorder?: PiSessionRecorder;
  private readonly modelFetch?: typeof globalThis.fetch;
  private readonly modelCallObserver?: ModelCallObserver;
  private readonly onContextDecision?: PiAgentRuntimeOptions["onContextDecision"];

  constructor(options: PiAgentRuntimeOptions = {}) {
    // A mistyped cap fails when the worker or API starts, not on the first tool call.
    maxToolCallsPerTurn();
    this.modelFetch = options.modelFetch;
    this.modelCallObserver = options.modelCallObserver;
    this.onContextDecision = options.onContextDecision;
    this.sessionRecorder = options.sessionRoot
      ? new PiJsonlSessionRecorder(options.sessionRoot)
      : undefined;
  }

  describe() {
    return {
      id: "pi",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        liveMemory: true,
        streaming: true,
        compaction: true,
        tools: true,
        scripted: false,
      },
    };
  }

  async abort(runId: string): Promise<void> {
    const active = running.get(runId);
    active?.controller.abort();
    await active?.work;
  }

  run(
    request: AgentRunRequest,
    context?: Partial<AdapterContext>,
  ): AsyncIterableIterator<AgentRuntimeEvent> {
    const controller = new AbortController();
    const events = this.runEvents(request, controller, context);
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: () => events.next(),
      return: () => {
        // An async generator queues return() behind a pending next(). Abort
        // immediately so a quiet model request can settle that pending read.
        controller.abort();
        return events.return();
      },
      throw: (error) => {
        controller.abort();
        return events.throw(error);
      },
    };
  }

  private async *runEvents(
    request: AgentRunRequest,
    controller: AbortController,
    context?: Partial<AdapterContext>,
  ): AsyncGenerator<AgentRuntimeEvent, void> {
    const signal = context?.signal
      ? AbortSignal.any([controller.signal, context.signal])
      : controller.signal;
    const queue = createQueue();
    let thinking = false;
    const setThinking = (active: boolean) => {
      const next = active && !signal.aborted;
      if (thinking === next) return;
      thinking = next;
      queue.push({ type: "thinking", active: next });
    };
    const stopThinking = () => setThinking(false);
    signal.addEventListener("abort", stopThinking, { once: true });

    const work = withPiTelemetry(request, async (span) => {
      let trackedBudget: ToolCallBudget | undefined;
      let yielded = false;
      let handBackFailed = false;
      // Queue behind the step's reply events and wait for the executor before the next request.
      const saveStep = (checkpoint: string, action: "continue" | "yield", retryAt?: number) =>
        new Promise<boolean>((resolve) => {
          if (signal.aborted) return resolve(false);
          const stop = () => resolve(false);
          signal.addEventListener("abort", stop, { once: true });
          const answer = (handedBack: boolean) => {
            signal.removeEventListener("abort", stop);
            resolve(handedBack);
          };
          queue.push(
            action === "yield"
              ? { type: "yielded", retryAt, checkpoint, answer }
              : { type: "checkpoint", blob: checkpoint, resume: () => answer(false) },
          );
        });
      let resumeHost: ToolHost | undefined;
      try {
        const saved = request.turnCheckpoint
          ? restoreTurnCheckpoint(request.turnCheckpoint, request.model)
          : undefined;
        const savedMode = saved?.computerMode;
        // An executor that resolved the pinned models already passes them in.
        if (savedMode && !request.computerModel) {
          const pinned = await restoreComputerModels(request, savedMode);
          request = { ...request, model: pinned.main, computerModel: pinned.computer };
        } else if (
          !savedMode &&
          saved?.backupModel &&
          !sameModelTarget(saved.backupModel, request.model)
        ) {
          request = { ...request, model: await restoreTurnModel(request, saved.backupModel) };
        }
        const selectedModel = resolveRuntimeModel(request.model);
        if (!selectedModel.model) {
          queue.push({
            type: "text",
            text: `Unknown model ${selectedModel.provider}/${selectedModel.modelId}`,
          });
          queue.push({ type: "done" });
          return;
        }
        // Overlap the initial steering DB probe with model, tool, and host setup.
        let initialSteeringPromise: Promise<AgentSteeringMessage[]> | undefined;
        if (request.claimSteering) {
          request.onResponseStage?.("steering_start");
          initialSteeringPromise = request.claimSteering([]).finally(() => {
            request.onResponseStage?.("steering_done");
          });
          // Observed early so a synchronous setup throw never creates an unhandled rejection.
          void bestEffort("claim initial steering", initialSteeringPromise);
        }
        const { models, model, apiKey } = selectedModel;
        const toolDefs = request.tools;
        const completionModel = modelForCompletion(
          model,
          request.model.maxTokens,
          request.contextBudgetTokens,
        );
        trackedBudget = toolCallBudgetFor(
          request.runId,
          typeof saved?.toolCallCount === "number" ? saved.toolCallCount : 0,
        );
        const initialModelTarget: RuntimeModelTarget = {
          media: request.loadTurnMedia && turnMedia(request.loadTurnMedia, model, request.model),
          config: request.model,
          models,
          model: completionModel,
          cardMaxTokens: cardOutputCeiling(model, selectedModel.hasCardCeiling),
          apiKey,
          credentials: selectedModel.credentials,
        };
        const computer = request.computerModel
          ? computerTarget(request.computerModel, request.contextBudgetTokens)
          : undefined;
        let mode = savedMode?.mode ?? "main";
        // Where the current computer-mode span began; a resumed span is not known, so it is all.
        let computerFrom = 0;
        // The last finished span, whose reasoning is not the main model's, even on the same model id.
        let computerSpan: [number, number] | undefined;
        let mainTarget = initialModelTarget;
        let computerMode: ComputerModeCheckpoint | undefined = computer
          ? {
              version: 1,
              mode,
              main: turnModelSelection(request.model),
              computer: turnModelSelection(computer.config),
            }
          : undefined;
        const host: ToolHost = {
          queue,
          context,
          modelFetch: this.modelFetch,
          onContextDecision: this.onContextDecision,
          modelCallObserver: this.modelCallObserver,
          request,
          activeModel: mode === "computer" ? computer! : initialModelTarget,
          computerModeAllowed: computer ? () => mode === "computer" : undefined,
          models,
          model: completionModel,
          apiKey,
          toolCallBudget: trackedBudget,
          toolCallSeq: { value: 0 },
          providerToolCallIds: new Map(),
          liveToolNames: request.liveMemory ? new Map() : undefined,
          abortTurn: () => undefined,
          signal,
          pausePending: false,
          pendingShells: [],
          modelResponses: 0,
          steersBudgetWarning: true,
        };
        resumeHost = host;
        const output = createTurnOutput(host, saved?.quotaContinuation);
        host.hasNarrated = output.hasNarrated;
        const { tools: allTools, definitions } = prepareAgentTools(toolDefs, host);
        const prepared = await preparePiTurn(
          host,
          allTools,
          this.sessionRecorder,
          definitions,
          initialSteeringPromise,
        );
        request.onResponseStage?.("pi_prepared");
        const {
          toolsByAgentName,
          history,
          representedHistoryIds,
          systemPrompt,
          piSession,
          toolCallIds,
        } = prepared;
        let tools = allTools;
        const thinkingLevel = thinkingLevelFor(model, request.model.thinkingLevel);
        const contextPolicyFor = (
          target: RuntimeModelTarget,
          checkpointProof?: TurnCheckpoint["cacheProof"],
        ) =>
          createRuntimeContextPolicy({ ...request, model: target.config }, context, {
            checkpointProof,
            credentialScope: target.credentials?.accessToken ?? target.apiKey,
            imageTokens: estimatePiImageTokens,
            toolResultRecoveryNotice: host.toolResultRecovery?.notice,
          });
        let contextPolicy = contextPolicyFor(host.activeModel, saved?.cacheProof);
        const replayBudget = Number(process.env.RAKAZO_REPLAYED_TOOL_TEXT_BUDGET_BYTES ?? 0);
        const wireContext = (prepared: Context) =>
          withLeadingUser(
            host.toolResultRecovery && Number.isSafeInteger(replayBudget) && replayBudget > 0
              ? projectReplayedToolResults(
                  prepared,
                  host.toolResultRecovery,
                  replayBudget,
                  request.verbatimMcpServers,
                )
              : prepared,
          );
        let sentContext: { context: Context; sourceLength: number } | undefined;
        const prepareContext = (
          ctx: Context,
          target: RuntimeModelTarget,
          outputTokens?: number,
        ) => {
          try {
            const prepared = contextPolicy.prepareContext(ctx, target.model, outputTokens);
            // The checkpoint keeps what the policy chose; the opening turn is added to each call.
            sentContext = { context: prepared, sourceLength: ctx.messages.length };
            return wireContext(prepared);
          } catch (error) {
            if (error instanceof ContextBudgetError) {
              getLogger().warn("model.context_limit.exceeded", {
                runId: request.runId,
                provider: target.config.provider,
                model: target.config.id,
                ...error.budget,
              });
            }
            throw error;
          }
        };
        const usageHooks = {
          imageTokens: estimatePiImageTokens,
          recordUsage: request.onUsage,
          staticInstructionsLength: request.turnCheckpoint
            ? undefined
            : request.staticInstructionsLength,
          onUsage: (usage: AgentUsage, upstream?: Upstream) => {
            contextPolicy.onUsage(usage, upstream);
            const decision = contextPolicy.getDecision();
            if (decision?.turnReuse) {
              const { previousInputTokens, previousUpstream, ...diagnostic } = decision.turnReuse;
              getLogger().info("model.turn_cache", {
                ...diagnostic,
                userTriggered: request.userTriggered,
                operation: request.usageOperationKind ?? "answer",
                api: activeStreamTarget.model.api,
                strategy: decision.strategy,
                ...turnHistorySignals(request.history),
                droppedMessages: decision.droppedMessages,
                truncatedToolResults: decision.truncatedToolResults,
                // Log numeric buckets together. Keys containing "token" are secret-redacted.
                ...cacheObservation(
                  activeStreamTarget.model,
                  usage,
                  previousInputTokens,
                  previousUpstream,
                  upstream,
                ),
              });
            }
            if (decision)
              this.onContextDecision?.({
                ...decision,
                runId: request.runId,
                usage,
              });
          },
        };
        // The idle watchdog may clone a terminal message, preserving its content array. Each
        // failure records whether the provider had accepted that request before it failed.
        const providerFailures = new WeakMap<AssistantMessage["content"], boolean>();
        const rejectedRequests: RejectedProviderRequest[] = [];
        const hasBackups = Boolean(request.fallbackModels?.length);
        let agent: Agent;
        let activeStreamTarget = host.activeModel;
        const budget = turnBudget(host.toolCallBudget, request.wrapUpAfterToolCalls);
        let fallbackState: FallbackStreamState = {
          request,
          getActive: () => activeStreamTarget,
          signal,
          isProviderFailure: (message) => providerFailures.has(message.content),
          attempted: new Set<string>(),
          backupOutcomes: new Map(),
          selfRecoveries: 0,
          cutReplies: new WeakMap(),
          retriesEmptyReply: output.wouldEndEmpty,
          onRetrying: output.onRetrying,
          requiresImageInput: () => prepared.hasCurrentImages,
          stream: (target, ctx, options) => {
            let accepted = false;
            if (prepared.hasCurrentImages && !targetAcceptsImages(target)) {
              throw new Error(MODEL_IMAGE_INPUT_ERROR);
            }
            // Scope the session after fallback selects the connection, independently of history.
            const config = target.config;
            const promptCacheKey =
              target.model.compat &&
              "promptCacheKeyMode" in target.model.compat &&
              target.model.compat.promptCacheKeyMode === "enabled";
            const sessionAffinity = config.cacheCapabilities?.sessionAffinity === true;
            if (
              config.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
              (sessionAffinity || promptCacheKey)
            ) {
              const sessionId = createHash("sha256")
                .update(
                  JSON.stringify([
                    context?.spaceId,
                    context?.userId,
                    request.threadId,
                    request.botId,
                    config.connectionId,
                    config.baseUrl,
                  ]),
                )
                .digest("hex");
              options = {
                ...options,
                sessionId,
                ...(sessionAffinity
                  ? { headers: { "x-session-id": sessionId, ...options?.headers } }
                  : {}),
              };
            }
            const requestedCacheRetention = target.config.cacheCapabilities?.retentionMode;
            const cacheRetention = effectivePiCacheRetention(
              target.model,
              requestedCacheRetention,
              request.preferLongAnthropicCache,
            );
            return withPiThinkingActivity(
              reliableModelStream(
                target.models,
                target.model,
                ctx,
                withCloudflareAuth(target.config, options),
                target.config.maxTokens,
                () => target.credentials?.accessToken ?? target.apiKey,
                (preparedOptions) => {
                  preparedOptions.signal?.throwIfAborted();
                  const preparedContext = prepareContext(ctx, target, preparedOptions.maxTokens);
                  return observedPiStream(
                    target.models,
                    target.model,
                    preparedContext,
                    target.media && prepared.currentPrompt
                      ? target.media(
                          preparedOptions,
                          prepared.currentPrompt,
                          contextPolicy.remainingInputTokens(
                            target.model,
                            preparedOptions.maxTokens,
                          ),
                        )
                      : preparedOptions,
                    (event) => queue.push(event),
                    target.config.callObserver ?? this.modelCallObserver,
                    {
                      operationKind: request.usageOperationKind ?? "answer",
                      userId: context?.userId,
                      runId: request.runId,
                      billing: target.config.billing,
                    },
                    {
                      ...usageHooks,
                      shortTrailingCache:
                        requestedCacheRetention === undefined && cacheRetention === "long",
                      onProviderError: (message) => providerFailures.set(message.content, accepted),
                      onRejectedRequest: (rejection, model) => {
                        accepted = !rejection;
                        if (rejection) {
                          if (rejectedRequests.push(rejection) > MAX_REJECTED_REQUESTS)
                            rejectedRequests.shift();
                          return;
                        }
                        // That model recovered; another model's rejection still explains a failure.
                        for (let index = rejectedRequests.length - 1; index >= 0; index -= 1) {
                          const entry = rejectedRequests[index];
                          if (entry?.provider === model.provider && entry.model === model.id)
                            rejectedRequests.splice(index, 1);
                        }
                      },
                    },
                  );
                },
                cacheRetention,
                () => request.onResponseStage?.("model_fetch"),
              ),
              setThinking,
            );
          },
          onContextLimit: (contextWindow) => {
            const target = resizeRuntimeTarget(activeStreamTarget, contextWindow);
            activeStreamTarget = target;
            host.activeModel = target;
            host.model = target.model;
            agent.state.model = target.model;
            contextPolicy = contextPolicyFor(target);
          },
          // A throwaway policy, so judging a backup leaves the active policy's sent transcript
          // alone. Cache use is recorded only on usage, which a throwaway never sees. The opening
          // turn is added as on each call, so the backup is judged on what it would be sent.
          prepareForTarget: (target, ctx, outputTokens) => {
            const policy = contextPolicyFor(target);
            const prepared = policy.prepareContext(ctx, target.model, outputTokens);
            return {
              context: { ...ctx, ...wireContext(prepared) },
              bounded: policy.getDecision()?.strategy !== "current",
            };
          },
          onSwitch: async (target) => {
            await request.onModelChange?.(target.config.provider, target.config.id);
            activeStreamTarget = target;
            contextPolicy = contextPolicyFor(target);
            host.activeModel = target;
            // A backup keeps its own effort.
            const nextThinkingLevel = thinkingLevelFor(
              target.model,
              target.config.thinkingLevel ??
                (sameModelTarget(target.config, request.model)
                  ? request.model.thinkingLevel
                  : undefined),
            );
            agent.state.model = target.model;
            agent.state.thinkingLevel = nextThinkingLevel;
            host.models = target.models;
            host.model = target.model;
            host.apiKey = target.credentials?.accessToken ?? target.apiKey;
          },
        };
        const mainFallbackState = fallbackState;
        const computerFallbackState: FallbackStreamState | undefined = computer
          ? {
              ...fallbackState,
              request: { ...request, model: computer.config, fallbackModels: [] },
              attempted: new Set(),
              backupOutcomes: new Map(),
            }
          : undefined;
        const setTarget = (target: RuntimeModelTarget) => {
          // Keep message origin metadata: Pi's per-provider serializers translate foreign
          // reasoning signatures and tool/result IDs together, including after resume.
          activeStreamTarget = target;
          host.activeModel = target;
          host.models = target.models;
          host.model = target.model;
          host.apiKey = target.credentials?.accessToken ?? target.apiKey;
          if (agent) {
            contextPolicy = contextPolicyFor(target);
            agent.state.model = target.model;
            agent.state.thinkingLevel = thinkingLevelFor(target.model, target.config.thinkingLevel);
          }
        };
        const modeTools = () => {
          if (!computer) return allTools;
          const transition = computerTransitionTool(
            mode,
            async () => {
              const next = mode === "main" ? computer : mainTarget;
              await request.onModelChange?.(
                next.config.provider,
                next.config.id,
                next === computer,
              );
              signal.throwIfAborted();
              if (mode === "main") {
                mainTarget = {
                  ...activeStreamTarget,
                  config: {
                    ...activeStreamTarget.config,
                    thinkingLevel: agent.state.thinkingLevel,
                  },
                };
                mode = "computer";
                computerFrom = agent.state.messages.length;
                fallbackState = computerFallbackState!;
                setTarget(computer);
              } else {
                mode = "main";
                computerSpan = [computerFrom, agent.state.messages.length];
                fallbackState = mainFallbackState;
                setTarget(mainTarget);
              }
              computerMode = {
                version: 1,
                mode,
                main: turnModelSelection(mainTarget.config),
                computer: turnModelSelection(computer.config),
              };
              if (mode === "computer")
                fallbackState.messagesBeforeSwitch = agent.state.messages.length;
              tools = modeTools();
              agent.state.tools = tools;
            },
            signal,
          );
          if (
            allTools.some((tool) =>
              ["enter_computer_mode", "leave_computer_mode"].includes(tool.name),
            )
          )
            throw new Error("Computer mode tool name collision");
          return [
            ...allTools.filter(
              (tool) => mode === "computer" || !COMPUTER_MODE_TOOLS.has(tool.label),
            ),
            transition,
          ];
        };
        tools = modeTools();
        if (computer) {
          fallbackState = mode === "computer" ? computerFallbackState! : mainFallbackState;
          setTarget(activeStreamTarget);
          if (savedMode)
            await request.onModelChange?.(
              activeStreamTarget.config.provider,
              activeStreamTarget.config.id,
              mode === "computer",
            );
        }
        agent = new Agent({
          sessionId: conversationSessionId(request.threadId, request.botId),
          steeringMode: "all",
          streamFn: (_m, ctx, options) => {
            request.onResponseStage?.("model_request");
            return uniqueToolCallIdStream(
              fallbackAwareModelStream(
                fallbackState,
                ctx,
                withAutomatedLabels({ ...options, fetch: this.modelFetch ?? options?.fetch }),
              ),
              toolCallIds,
            );
          },
          getApiKey:
            hasBackups || computer
              ? async () => activeStreamTarget.credentials?.accessToken ?? activeStreamTarget.apiKey
              : async () => apiKey,
          finishTurn: async (turn, turnSignal) => {
            let finishedShells: string | undefined;
            await deliverFinishedShells(
              (text) => {
                finishedShells = text;
              },
              host.pendingShells,
              turn,
              turnSignal,
            );
            // A process may die during the next model call without ever seeing a stop signal.
            // Save only whole batches. A running shell still owes this process its output.
            const handBack = request.yieldSignal?.aborted && !handBackFailed;
            if (
              (handBack || (request.checkpointSteps && !host.toolCallBudget.exceeded)) &&
              turn.toolResults.length > 0 &&
              !signal.aborted &&
              !turnSignal?.aborted &&
              !host.pausePending &&
              !output.terminatedReply &&
              !output.joiningReply &&
              host.pendingShells.length === 0
            ) {
              const checkpoint = turnCheckpointAt("");
              if (finishedShells)
                checkpoint.messages.push({
                  role: "user",
                  content: finishedShells,
                  timestamp: Date.now(),
                });
              if (
                await saveStep(serializeTurnCheckpoint(checkpoint), handBack ? "yield" : "continue")
              ) {
                yielded = true;
                return { action: "end" };
              }
              if (handBack) handBackFailed = true;
            }
            // An external abort still lets the run fail; internal stops end the loop cleanly.
            if (
              !signal.aborted &&
              isTurnEndingAfterToolBatch({
                pausePending: host.pausePending,
                terminatedReply: output.terminatedReply,
                toolCallBudgetExceeded: host.toolCallBudget.exceeded,
              })
            ) {
              return { action: "end" };
            }
            if (turn.toolResults.length > 0 && !signal.aborted) {
              const next = budget.afterTools();
              if (next?.action === "end") return next;
              appendLiveMemory(host, turn.toolResults);
              if (next) agent.steer({ role: "user", content: next.content, timestamp: Date.now() });
            }
            // Steered, so the output reaches the next model request like a tool result. A
            // follow-up waits until the model stops and then costs one model turn each.
            if (finishedShells)
              agent.steer({ role: "user", content: finishedShells, timestamp: Date.now() });
          },
          prepareNextTurnWithContext: async (turn, turnSignal) => {
            const update = computer
              ? {
                  context: {
                    ...turn.context,
                    tools,
                    messages:
                      mode === "main" && computerSpan
                        ? withoutThinkingFrom(turn.context.messages, ...computerSpan)
                        : turn.context.messages,
                  },
                  model: activeStreamTarget.model,
                  thinkingLevel: thinkingLevelFor(
                    activeStreamTarget.model,
                    activeStreamTarget.config.thinkingLevel,
                  ),
                }
              : undefined;
            if (
              turnSignal?.aborted ||
              isTurnEndingAfterToolBatch({
                pausePending: host.pausePending,
                terminatedReply: output.terminatedReply,
                toolCallBudgetExceeded: host.toolCallBudget.exceeded,
              })
            )
              return update;
            const messages = await prepared.claimSteering();
            if (!messages) return update;
            // Returned rather than steered: Pi polls its steering queue once per turn before
            // this hook runs, and skips the poll after it when that one found a message, such
            // as a finished shell's output. Returned messages always go into the next request.
            return { ...update, messages };
          },
          initialState: {
            systemPrompt,
            model: activeStreamTarget.model,
            thinkingLevel: computer
              ? thinkingLevelFor(activeStreamTarget.model, activeStreamTarget.config.thinkingLevel)
              : thinkingLevel,
            tools,
            messages: history,
          },
        });

        const turnCheckpointAt = (pendingToolCallId: string) => {
          const active = activeStreamTarget.config;
          const backup =
            !computerMode &&
            active.connectionId &&
            (saved?.backupModel || !sameModelTarget(active, request.model))
              ? turnModelSelection(active)
              : undefined;
          const checkpoint = buildTurnCheckpoint({
            sentContext,
            stateMessages: agent.state.messages,
            scriptExecution: host.scriptExecution,
            restoringCalls: prepared.restoringCalls,
            tools,
            pendingToolCallId,
            toolCallCount: host.toolCallBudget.count,
            computerMode,
            backupModel: backup,
            mainModelConfig: mode === "main" ? activeStreamTarget.config : mainTarget.config,
            provider: activeStreamTarget.model.provider,
            modelId: activeStreamTarget.model.id,
            systemPrompt,
            representedHistoryIds,
            turnMessageIds: prepared.turnMessageIds,
            foundConnectorTools: host.foundConnectorTools,
          });
          return { ...checkpoint, cacheProof: contextPolicy.checkpointProof() };
        };
        host.captureCheckpoint = async (toolCallId, executionId) => {
          if (!request.onCheckpoint) return;
          const checkpoint = turnCheckpointAt(toolCallId);
          await request.onCheckpoint(
            () => serializeCapturedTurnCheckpoint(checkpoint, output.finishedCalls),
            executionId,
          );
        };

        const onAbort = () => {
          agent.abort();
        };
        host.abortTurn = onAbort;
        if (signal.aborted) {
          queue.push({ type: "done", text: "stopped" });
          return;
        }
        signal.addEventListener("abort", onAbort);

        output.subscribe(agent, {
          stopThinking,
          piSession,
          toolsByAgentName,
          getFallbackState: () => fallbackState,
        });
        try {
          await prepared.start(agent, output, () => tools);
        } finally {
          try {
            await agent.waitForIdle();
          } finally {
            signal.removeEventListener("abort", onAbort);
          }
        }
        // A continuation that failed or stopped early still hands over what it wrote.
        output.releaseJoin();
        if (yielded) return;

        const last = agent.state.messages.at(-1);
        if (
          request.allowQuotaWait &&
          !signal.aborted &&
          !host.pausePending &&
          !output.terminatedReply &&
          mode === "main" &&
          last?.role === "assistant" &&
          last.stopReason === "error" &&
          providerFailures.has(last.content) &&
          last.errorMessage
        ) {
          const { kind, resetAt: retryAt, status } = normalizeRunError(last.errorMessage);
          if (
            kind === "spending" &&
            status === 429 &&
            retryAt &&
            // Longer delays overflow the run starter timer and fire immediately.
            retryAt - Date.now() <= 2_147_483_647
          ) {
            const checkpoint = turnCheckpointAt("");
            // Resolve the current bot selection on resume, even after a backup failed.
            delete checkpoint.backupModel;
            delete checkpoint.computerMode;
            // Never replay incomplete tool calls from the failed response.
            checkpoint.messages.pop();
            const partial = output.quotaContinuation();
            // Replace the previous join only when the same reply was interrupted again.
            const note = checkpoint.messages.at(-1);
            if (
              partial &&
              saved?.quotaContinuation &&
              note?.role === "user" &&
              note.content === CUT_REPLY_CONTINUATION_PROMPT &&
              checkpoint.messages.at(-2)?.role === "assistant" &&
              partial.text.startsWith(saved.quotaContinuation.text)
            ) {
              checkpoint.messages.splice(-2);
            }
            await deliverFinishedShells(
              (content) => {
                checkpoint.messages.push({ role: "user", content, timestamp: Date.now() });
              },
              host.pendingShells,
              { toolResults: [] },
              signal,
            );
            if (partial) {
              checkpoint.quotaContinuation = partial;
              checkpoint.messages.push(
                {
                  ...last,
                  stopReason: "stop",
                  errorMessage: undefined,
                  content: [{ type: "text", text: partial.text }],
                },
                { role: "user", content: CUT_REPLY_CONTINUATION_PROMPT, timestamp: Date.now() },
              );
            }
            yielded = await saveStep(serializeTurnCheckpoint(checkpoint), "yield", retryAt);
            if (yielded) return;
          }
        }

        const { streamed, budgetExceeded, terminalMessage } = await output.finish(agent, {
          ignoredWrapUp: budget.ignoredWrapUp,
          fallbackState,
          providerFailures,
          rejectedRequests,
        });
        // A turn that ended in the model's own reply is kept as it was sent.
        // Only a turn with its person's message in history can stand in for it there.
        if (
          request.onTranscript &&
          request.sourceMessageId &&
          prepared.turnMessageIds &&
          !budgetExceeded &&
          !output.terminatedReply
        ) {
          const transcript = host.pausePending
            ? undefined
            : captureTurnTranscript(
                sentContext?.context.messages,
                terminalMessage,
                [...prepared.turnMessageIds],
                request.sourceMessageId,
                contextPolicy.turnCache(),
              );
          if (transcript) request.onTranscript(transcript);
        } else if (request.onTranscript && request.sourceMessageId && prepared.turnMessageIds) {
          getLogger().info("model.turn_transcript_skipped", {
            reason: budgetExceeded ? "budget" : "tool-terminated",
          });
        }
        if (
          request.onVisibleTurnCache &&
          request.sourceMessageId &&
          !host.pausePending &&
          !budgetExceeded
        ) {
          const hint = captureVisibleHistoryPrefix(
            sentContext?.context.messages,
            request.sourceMessageId,
            contextPolicy.turnCache(),
          );
          if (hint) request.onVisibleTurnCache(hint);
        }
        queue.push(streamed.trim() ? { type: "done", text: streamed } : { type: "done" });
      } catch (error) {
        span?.setStatus({ status: "error" });
        const message = sanitizeError(errorMessage(error));
        queue.fail(
          error instanceof TransientModelError
            ? new TransientModelError(message)
            : error instanceof ModelAccountError
              ? new ModelAccountError(message)
              : error instanceof ModelOutputError
                ? new ModelOutputError(message)
                : attachRejectedRequests(new Error(message), rejectedRequestsOf(error) ?? []),
        );
      } finally {
        request.liveMemory?.close();
        stopThinking();
        signal.removeEventListener("abort", stopThinking);
        queue.close();
        if (trackedBudget) {
          const keepForResume =
            (signal.aborted || Boolean(resumeHost?.pausePending) || yielded) &&
            !trackedBudget.exceeded;
          releaseToolCallBudget(request.runId, keepForResume);
        }
      }
    });
    const active = { controller, work };
    running.set(request.runId, active);

    try {
      yield* queue.iterate();
    } finally {
      controller.abort();
      await work;
      if (running.get(request.runId) === active) running.delete(request.runId);
    }
  }
}
