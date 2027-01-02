import type {
  AssistantMessage,
  AssistantMessageEvent,
  ModelsSimpleStreamOptions,
  ModelThinkingLevel,
  ThinkingLevelMap,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import {
  isModelCredentialRejected,
  isRetryableProviderUnavailable,
  isTransientModelError,
} from "@rakazo/adapter-kit";
import { providerRateLimitResetAt } from "@rakazo/contracts";
import type { ModelBackupOutcome } from "@rakazo/core";
import {
  abortableDelay,
  errorMessage,
  isAbortError,
  isMalformedToolCallArguments,
  MODEL_CONTEXT_TOO_SMALL_ERROR,
  MODEL_OUTPUT_CUT_ERROR,
  MODEL_OUTPUT_LIMIT_ERROR,
  MODEL_REQUEST_LIMIT_ERROR,
  providerRejection,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { affordableOpenRouterOutput } from "../../models/endpoints/openrouter-output-budget.js";
import type { PacerSlot } from "../../models/endpoints/token-pacer.js";
import { pacerTokensPerMinute, sharedTokenPacer } from "../../models/endpoints/token-pacer.js";
import { estimateModelContextTokens } from "../../models/model-context.js";
import { modelProviderDefinition } from "../../models/model-provider-registry.js";
import { ModelImageLimitError } from "../context/context-pruning.js";
import { ContextBudgetError } from "../context/context-selection.js";
import { reportedContextWindow } from "../context/reported-context-window.js";
import {
  isThinkingSignatureMismatch,
  withoutThinkingBlocks,
  withoutThinkingFrom,
} from "../thinking-signatures.js";
import { isRetiredModelCredentialError } from "./models/pi-oauth.js";
import { estimatePiImageTokens } from "./pi-image-context.js";
import { createBackupSelector } from "./pi-runtime-backups.js";
import { assistantText, messageHasToolCall, sanitizeProviderError } from "./pi-runtime-errors.js";
import {
  cappedRequestedOutput,
  effectiveOutputReserve,
  modelStreamTimeoutMs,
  operatorMaxTokens,
  resolveCompletionMaxTokens,
} from "./pi-runtime-limits.js";
import type { RuntimeModelTarget } from "./pi-runtime-models.js";
import {
  acceptedReasoningEfforts,
  modelTargetKey,
  sameModelTarget,
  thinkingLevelFor,
  withOutputBudget,
} from "./pi-runtime-models.js";
import { DSML_ERROR, rejectTextToolCalls } from "./stream/pi-dsml.js";
import { MODEL_STREAM_IDLE_TIMEOUT_MESSAGE } from "./stream/pi-runtime-stream.js";

// Account for the provider's actual completion even if its output is rejected locally.
async function* pacedEvents(stream: AssistantMessageEventStream, slot: PacerSlot) {
  for await (const event of stream) {
    if (event.type === "error") slot.release();
    if (event.type === "done")
      slot.settle(event.message.usage.input + event.message.usage.cacheRead);
    yield event;
  }
}

const MODEL_PROVIDER_RETRY_DELAYS_MS = [2_000, 8_000, 20_000] as const;
/** Same-model repeats of a call that ended normally with nothing to show, before a backup. */
const EMPTY_REPLY_RETRIES = 2;

/** Why a reply ended before the model finished it. */
export type CutReplyReason = "connection" | "limit" | "tool";

export interface FallbackStreamState {
  request: AgentRunRequest;
  getActive(): RuntimeModelTarget;
  signal: AbortSignal;
  attempted: Set<string>;
  primaryFailure?: string;
  backupOutcomes: Map<string, ModelBackupOutcome>;
  /** Calls repeated, given more room or continued after a cut; bounded per run. */
  selfRecoveries: number;
  /** More room for the next call, after a call ran out of it inside a tool call. */
  nextCallRecovery?: { maxTokens?: number; thinkingLevel?: ModelThinkingLevel };
  /**
   * Replies ended early by a dropped connection or the output limit; the runtime asks the model
   * to continue them. Absent where nothing asks (subagents), so a cut there is not continued.
   */
  cutReplies?: WeakMap<AssistantMessage["content"], CutReplyReason>;
  /** The next call continues a cut reply, so a dropped connection there is not continued again. */
  continuingCutReply?: CutReplyReason;
  /**
   * Whether an empty reply now would leave the user with nothing at all. Such a reply is repeated
   * and then tried on the backups. Once the run has shown text or run tools, the runtime handles
   * an empty reply itself, so it passes through. Absent where nothing repeats one (subagents).
   */
  retriesEmptyReply?(): boolean;
  requiresImageInput(): boolean;
  onRetrying?(active: boolean): void;
  onSwitch(target: RuntimeModelTarget): Promise<void>;
  onContextLimit(contextWindow: number): void;
  /**
   * The context a backup's own context policy would send on its first call. The policy shortens
   * older tool results and drops older turns to fit the backup's window, so a backup is judged on
   * that, not on a transcript sized for the primary. Throws ContextBudgetError when nothing fits.
   */
  prepareForTarget(
    target: RuntimeModelTarget,
    context: TranscriptContext,
    outputTokens: number,
  ): { context: TranscriptContext; bounded: boolean };
  isProviderFailure(message: AssistantMessage): boolean;
  /** Set once a provider rejected replayed thinking signatures; see thinking-signatures.ts. */
  dropThinkingBlocks?: boolean;
  /** Output reservations reduced by a rejected request, scoped to this run and connection. */
  outputCaps?: Map<string, number>;
  /** Thinking levels narrowed to the reasoning efforts an endpoint accepts, scoped to this run and connection. */
  thinkingLevelMaps?: Map<string, ThinkingLevelMap>;
  /**
   * Messages written before the last switch to a backup model. Their thinking is bound to the
   * model and transcript it was written for, and the backup's policy starts with a rebuild that
   * can rewrite earlier messages, so requests leave that thinking out from the switch on.
   */
  messagesBeforeSwitch?: number;
  stream(
    target: RuntimeModelTarget,
    context: TranscriptContext,
    options: ModelsSimpleStreamOptions | undefined,
  ): AssistantMessageEventStream;
}

/**
 * Whether reply text counts as shown. With `blankIsEmpty`, whitespace-only text does not: a call
 * whose empty reply is repeated holds it back, so a blank reply can still be discarded.
 */
function isShownText(text: string, blankIsEmpty: boolean): boolean {
  return (blankIsEmpty ? text.trim() : text).length > 0;
}

/**
 * Reply text or a tool call. Thinking alone is never shown or run, so a call that has only
 * thought can be retried from scratch with its thinking discarded.
 */
function assistantHasVisibleOutput(message: AssistantMessage, blankIsEmpty = false): boolean {
  return message.content.some(
    (part) =>
      part.type === "toolCall" || (part.type === "text" && isShownText(part.text, blankIsEmpty)),
  );
}

/**
 * Reply text the user is shown as it streams. Thinking and tool calls are held back until the
 * call ends: no tool runs before then and nothing renders a tool call's arguments, so a call that
 * fails before any text can be retried from scratch with its partial tool calls discarded. With
 * `blankIsEmpty`, whitespace-only text is held back too.
 */
function eventHasVisibleText(
  event: Exclude<AssistantMessageEvent, { type: "done" } | { type: "error" }>,
  blankIsEmpty = false,
): boolean {
  if (event.type === "text_delta") return isShownText(event.delta, blankIsEmpty);
  if (event.type === "text_end") return isShownText(event.content, blankIsEmpty);
  return isShownText(assistantText(event.partial), blankIsEmpty);
}

export const MAX_SELF_RECOVERIES_PER_RUN = 3;
const MIN_CONTINUATION_OVERLAP = 4;
const MAX_CONTINUATION_OVERLAP = 240;

/**
 * How much of the start of a continuation repeats the end of the cut reply: the longest such
 * run of at least a few characters, up to about a sentence. Shorter matches are coincidence.
 */
export function continuationOverlap(
  cut: string,
  continuation: string,
  minimum = MIN_CONTINUATION_OVERLAP,
): number {
  const longest = Math.min(cut.length, continuation.length, MAX_CONTINUATION_OVERLAP);
  for (let size = longest; size >= minimum; size -= 1) {
    if (cut.endsWith(continuation.slice(0, size))) return size;
  }
  return 0;
}

// Models often open a continuation with an ellipsis before picking the words up again.
const CONTINUATION_MARKER = /^(?:…|\.{3})[^\S\n]*/;

/** Scan the marker once, even when its trailing spaces arrive one at a time. */
export function appendContinuation(
  join: { tail: string; held: string; markerLength?: number },
  delta: string,
): boolean {
  const previous = join.held.length;
  join.held += delta;
  if (join.held.length < 3) return false;
  if (join.markerLength === undefined) {
    join.markerLength = CONTINUATION_MARKER.exec(join.held)?.[0].length ?? 0;
  } else if (join.markerLength === previous) {
    join.markerLength += /^[^\S\n]*/.exec(delta)![0].length;
  }
  const overlap = Math.min(join.tail.length, MAX_CONTINUATION_OVERLAP);
  return join.held.length > overlap + Math.max(3, join.markerLength);
}

/**
 * How much of the start of a continuation to drop: its repeat of the end of the cut reply, and
 * an ellipsis before that repeat. An ellipsis that doesn't lead into a repeat is kept.
 */
export function continuationRepeat(cut: string, continuation: string, requested = false): number {
  if (requested) cut = cut.trimEnd();
  // Short requested repeats must cover the whole final word or cut fragment.
  const minimum = requested
    ? Math.min(MIN_CONTINUATION_OVERLAP, /\S+$/.exec(cut)?.[0].length ?? MIN_CONTINUATION_OVERLAP)
    : MIN_CONTINUATION_OVERLAP;
  const marker = CONTINUATION_MARKER.exec(continuation)?.[0] ?? "";
  const afterMarker = marker
    ? continuationOverlap(cut, continuation.slice(marker.length), minimum)
    : 0;
  return afterMarker
    ? marker.length + afterMarker
    : continuationOverlap(cut, continuation, minimum);
}
const LOWEST_FIRST_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function lowerThinkingLevel(
  model: RuntimeModelTarget["model"],
  thinkingLevel: ModelThinkingLevel,
): ModelThinkingLevel | undefined {
  const supported = getSupportedThinkingLevels(model);
  return LOWEST_FIRST_THINKING_LEVELS.slice(
    0,
    LOWEST_FIRST_THINKING_LEVELS.indexOf(thinkingLevel),
  ).findLast((level) => supported.includes(level));
}

/**
 * A call that spent its whole output budget before writing anything gets one more try with
 * more room: double the budget within the model's ceiling, the input reserve and any output cap
 * the provider asked for, or, when the user set the budget or it is already at that ceiling,
 * one thinking level less (never off, which some endpoints refuse).
 */
function lengthRecovery(
  target: RuntimeModelTarget,
  sentMaxTokens: number,
  thinkingLevel: ModelThinkingLevel,
  outputCap?: number,
): { maxTokens?: number; thinkingLevel?: ModelThinkingLevel } | undefined {
  if (target.config.maxTokens === undefined) {
    const doubled = Math.min(
      target.cardMaxTokens ?? Number.POSITIVE_INFINITY,
      outputCap ?? Number.POSITIVE_INFINITY,
      sentMaxTokens * 2,
    );
    const maxTokens = target.model.contextWindow
      ? effectiveOutputReserve(target.model.contextWindow, doubled)
      : doubled;
    if (Number.isFinite(maxTokens) && maxTokens > sentMaxTokens) return { maxTokens };
  }
  if (thinkingLevel === "off") return undefined;
  const lower = lowerThinkingLevel(target.model, thinkingLevel);
  return lower ? { thinkingLevel: lower } : undefined;
}

export function fallbackAwareModelStream(
  state: FallbackStreamState,
  context: TranscriptContext,
  options: ModelsSimpleStreamOptions | undefined,
): AssistantMessageEventStream {
  const output = new AssistantMessageEventStream();
  let retrying = false;
  const setRetrying = (active: boolean) => {
    if (retrying === active) return;
    retrying = active;
    state.onRetrying?.(active);
  };
  let lastPartial: AssistantMessage | undefined;
  const signal = options?.signal ? AbortSignal.any([state.signal, options.signal]) : state.signal;
  // Once a signature is rejected, requests omit those thinking blocks. Backup fit
  // must use that same context, or a usable backup can be skipped on discarded text.
  // A backup is judged on the context it would get after the switch, without earlier thinking.
  const requestContext = (switching = false) => {
    if (state.dropThinkingBlocks) return withoutThinkingBlocks(context);
    const before = switching ? context.messages.length : state.messagesBeforeSwitch;
    if (!before) return context;
    const messages = withoutThinkingFrom(context.messages, 0, before);
    return messages === context.messages ? context : { ...context, messages };
  };
  const signalAborted = () => signal.aborted;
  const recordFailure = (target: RuntimeModelTarget, error: string) => {
    if (sameModelTarget(target.config, state.request.model)) return;
    state.backupOutcomes.set(modelTargetKey(target.config), {
      provider: target.config.provider,
      modelId: target.config.id,
      status: "failed",
      reason: sanitizeProviderError(target.config.provider, error),
    });
  };
  const finishWithThrownError = (target: RuntimeModelTarget, error: unknown) => {
    const message = errorMessage(error);
    recordFailure(target, message);
    const aborted = signalAborted() || isAbortError(error);
    const stopReason: "aborted" | "error" = aborted ? "aborted" : "error";
    const failure: AssistantMessage = {
      role: "assistant",
      content: lastPartial?.content ?? [],
      api: target.model.api,
      provider: target.model.provider,
      model: target.model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      errorMessage: message,
      timestamp: Date.now(),
    };
    output.push({ type: "error", reason: stopReason, error: failure });
    output.end(failure);
  };
  const failIfAborted = (target: RuntimeModelTarget) => {
    if (!signalAborted()) return false;
    finishWithThrownError(target, new Error("Model request was aborted"));
    return true;
  };
  const nextBackup = createBackupSelector(state, signal, () => requestContext(true), options);
  /** Moves the run to the next usable backup; false when none is left. */
  const switchToNext = async (current: RuntimeModelTarget): Promise<boolean> => {
    const next = await nextBackup(current);
    if (!next || signalAborted()) return false;
    state.messagesBeforeSwitch = context.messages.length;
    await state.onSwitch(next);
    if (!signalAborted()) setRetrying(true);
    return true;
  };
  const run = async () => {
    let buffered: AssistantMessageEvent[] = [];
    let retries = 0;
    let recoveredIdle = false;
    let sizingFailure: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
    // Bound same-model retries. Explicit backups retain their per-model header
    // timeout: a post-header idle watchdog can already exceed that timeout.
    let startedAt = Date.now();
    const timeoutMs = options?.timeoutMs ?? modelStreamTimeoutMs();
    let firstRetryableError: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
    // Set once this call has been repeated after spending its output budget on nothing visible.
    let lengthRecovered = false;
    let regeneratedToolCall = false;
    let refreshedAuth = false;
    let emptyRetries = 0;
    let outputBudget = state.nextCallRecovery?.maxTokens;
    let thinkingOverride = state.nextCallRecovery?.thinkingLevel;
    state.nextCallRecovery = undefined;
    // Each backup gets a fresh deadline, retry allowance, and model-specific settings.
    const resetForBackup = () => {
      startedAt = Date.now();
      retries = 0;
      recoveredIdle = false;
      firstRetryableError = undefined;
      outputBudget = undefined;
      thinkingOverride = undefined;
      sizingFailure = undefined;
      lengthRecovered = false;
      refreshedAuth = false;
      emptyRetries = 0;
      buffered = [];
    };
    const continuingCutReply = state.continuingCutReply;
    state.continuingCutReply = undefined;
    if (continuingCutReply === "connection" && !signalAborted()) setRetrying(true);
    while (!signalAborted()) {
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      const failure = sizingFailure ?? firstRetryableError;
      if ((retries > 0 || sizingFailure) && remainingMs <= 0 && failure) {
        output.push(failure);
        output.end(failure.error);
        return;
      }
      const active = state.getActive();
      const connectionKey = modelTargetKey(active.config);
      const thinkingLevelMap = state.thinkingLevelMaps?.get(connectionKey);
      const target = thinkingLevelMap
        ? { ...active, model: { ...active.model, thinkingLevelMap } }
        : active;
      const outputCap = state.outputCaps?.get(connectionKey);
      const attemptOptions = {
        ...options,
        ...(retries > 0 || sizingFailure ? { timeoutMs: remainingMs } : {}),
        maxTokens: cappedRequestedOutput(options?.maxTokens, outputCap),
      };
      lastPartial = undefined;
      let sawVisibleOutput = false;
      // A call whose empty reply would be repeated holds back whitespace-only text until real
      // output arrives, so a blank reply can still be discarded and repeated.
      const blankIsEmpty = state.retriesEmptyReply?.() === true;
      let restart = false;
      let stream: AssistantMessageEventStream;
      // A backup runs at its own effort, never the main model's.
      const runsRequestModel = sameModelTarget(target.config, state.request.model);
      const requestedThinking =
        target.config.thinkingLevel ??
        (runsRequestModel ? (options?.reasoning ?? state.request.model.thinkingLevel) : undefined);
      const keepThinkingOff =
        requestedThinking === "off" &&
        active.model.thinkingLevelMap?.off !== null &&
        thinkingLevelMap?.off === null;
      const thinkingLevel =
        thinkingOverride ??
        (keepThinkingOff ? "off" : thinkingLevelFor(target.model, requestedThinking));
      const sentTarget = outputBudget ? withOutputBudget(target, outputBudget) : target;
      const sentMaxTokens = resolveCompletionMaxTokens(
        sentTarget.model.maxTokens,
        sentTarget.config.maxTokens,
        attemptOptions.maxTokens,
        sentTarget.model.reasoning,
        sentTarget.model.contextWindow,
        operatorMaxTokens(sentTarget.model),
      );
      // Wait only as long as RAKAZO_LOCAL_TOKENS_PER_MINUTE needs (token-pacer.ts).
      let paceSlot: PacerSlot | undefined;
      const paceLimit = pacerTokensPerMinute(target.config.provider);
      if (paceLimit !== undefined) {
        const paced = await sharedTokenPacer.acquire(
          `${target.config.provider}|${sentTarget.model.baseUrl}`,
          estimateModelContextTokens(requestContext(), estimatePiImageTokens),
          paceLimit,
          signal,
        );
        paceSlot = paced.slot;
        // Time spent pacing is not model time: keep it out of the request budget.
        startedAt += paced.waitedMs;
        if (paced.waitedMs >= 1_000) {
          getLogger().info("model.pacer.wait", {
            runId: state.request.runId,
            provider: target.config.provider,
            waitedMs: paced.waitedMs,
          });
        }
      }
      let lastResponseStatus: number | undefined;
      try {
        const apiKey = target.credentials?.accessToken ?? target.apiKey;
        const reasoning = thinkingLevel === "off" ? undefined : thinkingLevel;
        // With backups the switch replaces the SDK's retry, so a hung model is not waited on twice.
        const streamOptions = state.request.fallbackModels?.length
          ? { ...attemptOptions, apiKey, reasoning, maxRetries: 0 }
          : thinkingOverride || thinkingLevelMap
            ? { ...attemptOptions, reasoning }
            : attemptOptions;
        stream = state.stream(sentTarget, requestContext(), {
          ...streamOptions,
          onResponse: (response, requestModel) => {
            lastResponseStatus = response.status;
            return streamOptions.onResponse?.(response, requestModel);
          },
        });
      } catch (error) {
        paceSlot?.release();
        if (
          (error instanceof ContextBudgetError || error instanceof ModelImageLimitError) &&
          !signalAborted()
        ) {
          const diagnostic = sizingFailure?.error.errorMessage ?? error.message;
          const reason = sanitizeProviderError(target.config.provider, diagnostic);
          if (runsRequestModel) state.primaryFailure = reason;
          recordFailure(target, reason);
          if (await switchToNext(target)) {
            resetForBackup();
            continue;
          }
          return finishWithThrownError(target, reason);
        }
        return finishWithThrownError(target, error);
      }
      try {
        const events = paceSlot ? pacedEvents(stream, paceSlot) : stream;
        for await (const event of rejectTextToolCalls(events)) {
          if (event.type === "error") {
            recordFailure(target, event.error.errorMessage ?? "Model request failed.");
            const textToolCall = event.error.errorMessage === DSML_ERROR;
            let terminalEvent = event;
            let requestLimitTooSmall = false;
            const { status, requestLimit, pausedEndpoint } = providerRejection(
              event.error.errorMessage ?? "",
            );
            const providerError = { error: event.error, status };
            const requestTooLarge = requestLimit !== undefined;
            // A failed call runs none of its tool calls, so only text counts as shown.
            const hasTerminalVisibleOutput = isShownText(assistantText(event.error), blankIsEmpty);
            if (
              !sawVisibleOutput &&
              !hasTerminalVisibleOutput &&
              event.reason === "error" &&
              !signalAborted() &&
              !sizingFailure &&
              (textToolCall || state.isProviderFailure(event.error))
            ) {
              const malformedToolCall =
                !requestTooLarge &&
                (textToolCall ||
                  event.error.rawStopReason === "MALFORMED_FUNCTION_CALL" ||
                  isMalformedToolCallArguments(event.error.errorMessage ?? ""));
              if (
                malformedToolCall &&
                !regeneratedToolCall &&
                state.selfRecoveries < MAX_SELF_RECOVERIES_PER_RUN
              ) {
                // The provider rejected its own output. Regenerate only this model step;
                // the context already contains the results of all previously executed tools.
                regeneratedToolCall = true;
                state.selfRecoveries += 1;
                getLogger().info("model.malformed_tool_call.retry", {
                  runId: state.request.runId,
                  provider: target.config.provider,
                  model: target.config.id,
                });
                lastPartial = undefined;
                buffered = [];
                restart = true;
                break;
              }
              const requestWindow = modelProviderDefinition(
                target.config.provider,
              )?.requestContextWindow?.(
                status,
                event.error.errorMessage,
                target.model.contextWindow,
              );
              const contextWindow =
                requestWindow ??
                reportedContextWindow(
                  target.config.provider,
                  event.error.errorMessage,
                  target.model.contextWindow,
                );
              if (contextWindow !== undefined && Date.now() - startedAt < timeoutMs) {
                const requiredContext = requestContext();
                const minimumInput = estimateModelContextTokens({
                  ...requiredContext,
                  messages: requiredContext.messages.filter((message) => message.role === "system"),
                });
                const outputReserve = effectiveOutputReserve(contextWindow, sentMaxTokens);
                requestLimitTooSmall = minimumInput >= contextWindow - outputReserve;
                getLogger().info(
                  requestLimitTooSmall
                    ? "model.context_limit.refused"
                    : "model.context_limit.reduced",
                  {
                    runId: state.request.runId,
                    provider: target.config.provider,
                    model: target.config.id,
                    contextWindow,
                  },
                );
                if (!requestLimitTooSmall) {
                  state.onContextLimit(contextWindow);
                  sizingFailure = event;
                  buffered = [];
                  restart = true;
                  break;
                }
                if (status !== 413 || requestWindow !== undefined) {
                  const limitError =
                    requestWindow === undefined
                      ? MODEL_CONTEXT_TOO_SMALL_ERROR
                      : MODEL_REQUEST_LIMIT_ERROR;
                  terminalEvent = { ...event, error: { ...event.error, errorMessage: limitError } };
                  recordFailure(target, limitError);
                }
              }
              const affordable = affordableOpenRouterOutput(
                target.config.provider,
                event.error.errorMessage,
                sentMaxTokens,
              );
              if (affordable !== undefined && Date.now() - startedAt < timeoutMs) {
                state.outputCaps ??= new Map();
                state.outputCaps.set(connectionKey, affordable);
                getLogger().info("model.output_reservation.reduced", {
                  runId: state.request.runId,
                  provider: target.config.provider,
                  model: target.config.id,
                  requestedMaxTokens: sentMaxTokens,
                  effectiveMaxTokens: affordable,
                });
                sizingFailure = event;
                buffered = [];
                restart = true;
                break;
              }
            }
            const narrowedThinking =
              !sawVisibleOutput &&
              !hasTerminalVisibleOutput &&
              event.reason === "error" &&
              !signalAborted() &&
              !requestTooLarge &&
              !thinkingLevelMap
                ? acceptedReasoningEfforts(target.model, event.error.errorMessage)
                : undefined;
            if (narrowedThinking) {
              // Responses defaults to "none" unless the map explicitly suppresses it.
              if (thinkingLevel === "off" && !narrowedThinking.off) narrowedThinking.off = null;
              state.thinkingLevelMaps ??= new Map();
              state.thinkingLevelMaps.set(connectionKey, narrowedThinking);
              // A refused effort is otherwise rounded up, back to the one that ran out of room.
              if (thinkingOverride) {
                thinkingOverride = lowerThinkingLevel(
                  { ...target.model, thinkingLevelMap: narrowedThinking },
                  thinkingOverride,
                );
              }
              buffered = [];
              restart = true;
              break;
            }
            if (
              !sawVisibleOutput &&
              !hasTerminalVisibleOutput &&
              event.reason === "error" &&
              !signalAborted() &&
              !requestTooLarge &&
              !state.dropThinkingBlocks &&
              isThinkingSignatureMismatch(event.error.errorMessage)
            ) {
              // Later calls in this run skip the stale thinking up front instead of failing first.
              state.dropThinkingBlocks = true;
              buffered = [];
              restart = true;
              break;
            }
            const rejectedAuth =
              lastResponseStatus === 401 ||
              status === 401 ||
              isModelCredentialRejected(event.error);
            if (
              !sawVisibleOutput &&
              !hasTerminalVisibleOutput &&
              event.reason === "error" &&
              !signalAborted() &&
              state.isProviderFailure(event.error) &&
              rejectedAuth &&
              !refreshedAuth &&
              target.credentials?.accessToken
            ) {
              refreshedAuth = true;
              const rejectedToken = target.credentials.accessToken;
              try {
                if (await target.credentials.refreshRejected(rejectedToken, { signal })) {
                  getLogger().info("model.oauth_rejected.refreshed", {
                    runId: state.request.runId,
                    provider: target.config.provider,
                    model: target.config.id,
                  });
                  buffered = [];
                  restart = true;
                  break;
                }
              } catch (refreshError) {
                if (signalAborted() || isAbortError(refreshError)) {
                  failIfAborted(target);
                  return;
                }
                if (isRetiredModelCredentialError(refreshError)) {
                  terminalEvent = {
                    ...event,
                    error: { ...event.error, errorMessage: refreshError.message },
                  };
                  recordFailure(target, refreshError.message);
                }
              }
            }
            const requiresDifferentModel =
              requestLimitTooSmall || requestTooLarge || pausedEndpoint;
            if (
              !sawVisibleOutput &&
              !hasTerminalVisibleOutput &&
              event.reason === "error" &&
              !signalAborted() &&
              (textToolCall || state.isProviderFailure(event.error)) &&
              (requiresDifferentModel ||
                isRetryableProviderUnavailable(providerError) ||
                rejectedAuth)
            ) {
              const reason = terminalEvent.error.errorMessage ?? "Model request failed.";
              // A new rate window supersedes the one we already waited out.
              const reset = status === 429 ? providerRateLimitResetAt(reason) : undefined;
              if (
                runsRequestModel &&
                (requiresDifferentModel ||
                  reset !== undefined ||
                  state.primaryFailure === undefined)
              )
                state.primaryFailure = sanitizeProviderError(target.config.provider, reason);
              const switched = await switchToNext(target);
              if (failIfAborted(target)) return;
              if (switched) {
                resetForBackup();
                restart = true;
                break;
              }
              // A paused endpoint or a request that cannot fit needs a different model.
              // Other failures retry the same model only when they are transient.
              if (!requiresDifferentModel && isTransientModelError(providerError)) {
                firstRetryableError ??= event;
                const idle = event.error.errorMessage === MODEL_STREAM_IDLE_TIMEOUT_MESSAGE;
                const backoff = idle
                  ? recoveredIdle
                    ? undefined
                    : MODEL_PROVIDER_RETRY_DELAYS_MS[0]
                  : MODEL_PROVIDER_RETRY_DELAYS_MS[retries];
                if (idle && backoff !== undefined) {
                  // The post-header idle bound can outlast the header retry window.
                  // Renew it once for this empty call, retaining completed tool results.
                  recoveredIdle = true;
                  startedAt = Date.now();
                }
                // A rate window can outlast this call even when it resets within the hour.
                const now = Date.now();
                const delay = Math.max(backoff ?? 0, (reset ?? now) - now);
                if (backoff !== undefined && now - startedAt + delay < timeoutMs) {
                  retries += 1;
                  getLogger().info("model.retry_scheduled", {
                    runId: state.request.runId,
                    provider: target.config.provider,
                    model: target.config.id,
                    status,
                    retry: retries,
                    delayMs: delay,
                  });
                  setRetrying(true);
                  await abortableDelay(delay, signal);
                  if (failIfAborted(target)) return;
                  if (Date.now() - startedAt < timeoutMs) {
                    buffered = [];
                    restart = true;
                    break;
                  }
                }
                if (reset === undefined) terminalEvent = firstRetryableError;
              }
            }
            const cutText = lastPartial ? assistantText(lastPartial) : "";
            if (
              state.cutReplies &&
              sawVisibleOutput &&
              lastPartial &&
              cutText &&
              !continuingCutReply &&
              !messageHasToolCall(lastPartial) &&
              event.reason === "error" &&
              !signalAborted() &&
              state.selfRecoveries < MAX_SELF_RECOVERIES_PER_RUN &&
              (textToolCall || isTransientModelError(providerError))
            ) {
              // End the call with the text the user already sees; the runtime asks for the rest.
              // The terminal message can hold text that never arrived as a delta.
              const { errorMessage: _dropped, ...ended } = event.error;
              const cut: AssistantMessage = {
                ...ended,
                content: (assistantText(event.error) ? event.error : lastPartial).content.filter(
                  (part) => part.type === "text",
                ),
                stopReason: "stop",
              };
              state.selfRecoveries += 1;
              const reason = textToolCall ? "tool" : "connection";
              state.cutReplies.set(cut.content, reason);
              state.continuingCutReply = reason;
              for (const pending of buffered) output.push(pending);
              buffered = [];
              output.push({ type: "done", reason: "stop", message: cut });
              output.end(cut);
              return;
            }
            for (const pending of buffered) output.push(pending);
            buffered = [];
            const terminal =
              sawVisibleOutput && event.error.content.length === 0 && lastPartial
                ? { ...event, error: { ...event.error, content: lastPartial.content } }
                : terminalEvent;
            output.push(terminal);
            output.end(terminal.error);
            return;
          }
          if (event.type === "done") {
            sizingFailure = undefined;
            state.backupOutcomes.delete(modelTargetKey(target.config));
            if (
              event.message.stopReason === "length" &&
              !event.message.errorMessage &&
              messageHasToolCall(event.message)
            ) {
              // pi fails a tool call cut at the limit and asks for it again. That re-issue gets
              // more room; once the run's recoveries are spent, the run fails instead of looping.
              if (state.selfRecoveries >= MAX_SELF_RECOVERIES_PER_RUN) {
                const failure: AssistantMessage = {
                  ...event.message,
                  content: event.message.content.filter((part) => part.type !== "toolCall"),
                  stopReason: "error",
                  errorMessage: assistantText(event.message).trim()
                    ? MODEL_OUTPUT_CUT_ERROR
                    : MODEL_OUTPUT_LIMIT_ERROR,
                };
                for (const pending of buffered) output.push(pending);
                buffered = [];
                output.push({ type: "error", reason: "error", error: failure });
                output.end(failure);
                return;
              }
              state.selfRecoveries += 1;
              state.nextCallRecovery = lengthRecovery(
                target,
                sentMaxTokens,
                thinkingLevel,
                outputCap,
              );
            }
            if (
              state.cutReplies &&
              event.message.stopReason === "length" &&
              !event.message.errorMessage &&
              !messageHasToolCall(event.message) &&
              assistantText(event.message).trim() &&
              !signalAborted()
            ) {
              // A reply that ran out of room mid-way is not an answer. It is continued in a call
              // with more room, again if the continuation runs out too, while the run has
              // recoveries left; after that the run fails and keeps the text written so far.
              const ended: AssistantMessage = {
                ...event.message,
                content: event.message.content.filter((part) => part.type === "text"),
              };
              const message: AssistantMessage =
                state.selfRecoveries >= MAX_SELF_RECOVERIES_PER_RUN
                  ? { ...ended, stopReason: "error", errorMessage: MODEL_OUTPUT_CUT_ERROR }
                  : { ...ended, stopReason: "stop" };
              if (message.stopReason === "stop") {
                state.selfRecoveries += 1;
                state.cutReplies.set(message.content, "limit");
                state.continuingCutReply = "limit";
                state.nextCallRecovery = lengthRecovery(
                  target,
                  sentMaxTokens,
                  thinkingLevel,
                  outputCap,
                );
              }
              for (const pending of buffered) output.push(pending);
              buffered = [];
              output.push(
                message.stopReason === "stop"
                  ? { type: "done", reason: "stop", message }
                  : { type: "error", reason: "error", error: message },
              );
              output.end(message);
              return;
            }
            const recovery =
              !lengthRecovered &&
              event.message.stopReason === "length" &&
              !event.message.errorMessage &&
              !assistantHasVisibleOutput(event.message) &&
              state.selfRecoveries < MAX_SELF_RECOVERIES_PER_RUN &&
              !signalAborted()
                ? lengthRecovery(target, sentMaxTokens, thinkingLevel, outputCap)
                : undefined;
            if (recovery) {
              // Repeat the call from the same context; its thinking is discarded with `buffered`.
              state.selfRecoveries += 1;
              lengthRecovered = true;
              outputBudget = recovery.maxTokens ?? outputBudget;
              thinkingOverride = recovery.thinkingLevel ?? thinkingOverride;
              buffered = [];
              restart = true;
              break;
            }
            if (
              event.message.stopReason === "stop" &&
              !sawVisibleOutput &&
              blankIsEmpty &&
              !assistantHasVisibleOutput(event.message, true) &&
              !signalAborted()
            ) {
              // An empty or thinking-only reply is a provider glitch, not an answer. Repeat the
              // call from the same context with backoff, then try the backups; only when every
              // attempt is empty does the reply pass through. Its thinking is discarded with
              // `buffered`, so nothing of a repeated call reaches the transcript.
              getLogger().info("model.empty_reply", {
                outputTokens: event.message.usage.output,
                contentTypes: event.message.content.map((part) => part.type),
                runId: state.request.runId,
                provider: target.config.provider,
                model: target.config.id,
                retries: emptyRetries,
              });
              // A cancellation while waiting must not carry the discarded call's thinking.
              lastPartial = undefined;
              if (emptyRetries < EMPTY_REPLY_RETRIES) {
                setRetrying(true);
                await abortableDelay(MODEL_PROVIDER_RETRY_DELAYS_MS[emptyRetries] ?? 0, signal);
                if (failIfAborted(target)) return;
                emptyRetries += 1;
                // The empty call finished, so the next one gets its own request window.
                startedAt = Date.now();
                buffered = [];
                restart = true;
                break;
              }
              const reason = "Provider returned an empty response";
              if (runsRequestModel) {
                state.primaryFailure = `${reason} (${target.config.provider} ${target.config.id})`;
              } else {
                recordFailure(target, reason);
              }
              const switched = await switchToNext(target);
              if (failIfAborted(target)) return;
              if (switched) {
                resetForBackup();
                restart = true;
                break;
              }
            }
            state.primaryFailure = undefined;
            // A completed tool call or final-only reply can be the first usable output.
            setRetrying(false);
            for (const pending of buffered) output.push(pending);
            buffered = [];
            output.push(event);
            output.end(event.message);
            return;
          }
          lastPartial = {
            ...event.partial,
            content: event.partial.content.map((part) => ({ ...part })),
          };
          if (eventHasVisibleText(event, blankIsEmpty)) {
            setRetrying(false);
            sawVisibleOutput = true;
            for (const pending of buffered) output.push(pending);
            buffered = [];
            output.push(event);
          } else if (sawVisibleOutput) {
            output.push(event);
          } else {
            buffered.push(event);
          }
        }
      } catch (error) {
        for (const pending of buffered) output.push(pending);
        return finishWithThrownError(target, error);
      }
      if (restart) continue;
      for (const pending of buffered) output.push(pending);
      return finishWithThrownError(
        target,
        new Error("Model stream ended without a terminal event"),
      );
    }
    const target = state.getActive();
    finishWithThrownError(target, new Error("Model request was aborted"));
  };
  void run()
    .catch((error: unknown) => finishWithThrownError(state.getActive(), error))
    .finally(() => setRetrying(false));
  return output;
}
