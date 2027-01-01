import type { AssistantMessage, Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AgentRuntimeEvent, ModelCallObserver } from "@rakazo/adapter-kit";
import { pacerTokensPerMinute } from "../../models/endpoints/token-pacer.js";
import { isExactNoResponse } from "../../runs/assembly/silent-reply.js";
import { PROMPT_SUGGESTION_INSTRUCTION } from "../../runs/turn/prompt-suggestion.prompt.js";
import { LOCAL_PROVIDER_ID } from "./models/pi-local-provider-id.js";
import { estimatePiImageTokens } from "./pi-image-context.js";
import type { RuntimeModelTarget } from "./pi-runtime-models.js";
import { observedPiStream } from "./usage/pi-usage.js";

const PROMPT_SUGGESTION_MAX_TOKENS = 2_048;
const PROMPT_SUGGESTION_MAX_LENGTH = 160;

export interface CapturedWireCall {
  target: RuntimeModelTarget;
  context: Context;
  options: SimpleStreamOptions;
  shortTrailingCache: boolean;
}

interface PromptSuggestionSampleInput {
  wireCall: CapturedWireCall;
  terminalMessage: AssistantMessage;
  lastCallCacheTokens: number;
  modelCallObserver?: ModelCallObserver;
  userId?: string;
  runId: string;
  recordUsage?: (event: Extract<AgentRuntimeEvent, { type: "usage" }>) => void | Promise<void>;
}

/**
 * Normalizes and validates raw model output for a composer ghost-text suggestion.
 * Uses `isExactNoResponse` so suppression works in any language without phrase regexes.
 */
export function cleanPromptSuggestion(raw: string): string | null {
  const collapsed = raw.replaceAll(/\s+/g, " ").trim();
  if (!collapsed) return null;
  if (collapsed.length > PROMPT_SUGGESTION_MAX_LENGTH) return null;
  if (/[\p{Cc}]/u.test(collapsed)) return null;
  if (!/[\p{L}\p{N}]/u.test(collapsed)) return null;
  if (isExactNoResponse(collapsed.toUpperCase())) return null;
  return collapsed;
}

function supportsMidConvoEffort(target: RuntimeModelTarget): boolean {
  const compat = (target.model as { compat?: { supportsMidConvoEffort?: boolean } }).compat;
  return compat?.supportsMidConvoEffort === true;
}

function hasNonBlankText(message: AssistantMessage): boolean {
  return message.content.some((block) => block.type === "text" && block.text.trim().length > 0);
}

function hasToolCall(message: AssistantMessage): boolean {
  return message.content.some((block) => block.type === "toolCall");
}

/**
 * Cost & safety gate before offering a side-call sampler:
 * - Only runs when the turn ended cleanly with assistant text and no tool calls.
 * - Requires the final call to have used prompt caching (`cacheRead + cacheWrite > 0`).
 * - Skips local and token-paced providers.
 */
export function canBuildPromptSuggestionSampler(input: {
  wireCall: CapturedWireCall | undefined;
  terminalMessage: AssistantMessage | undefined;
  lastCallCacheTokens: number;
}): boolean {
  const { wireCall, terminalMessage, lastCallCacheTokens } = input;
  if (!wireCall || !terminalMessage) return false;
  if (terminalMessage.stopReason !== "stop") return false;
  if (hasToolCall(terminalMessage) || !hasNonBlankText(terminalMessage)) return false;
  if (lastCallCacheTokens <= 0) return false;
  const provider = wireCall.target.config.provider;
  if (provider === LOCAL_PROVIDER_ID || pacerTokensPerMinute(provider) !== undefined) return false;
  return true;
}

/**
 * Builds a self-contained side-call closure that reuses the completed turn's hot prompt cache.
 * Never mutates the completed run's context policy, abort signal, or thinking state.
 */
export function buildPromptSuggestionSampler(
  input: PromptSuggestionSampleInput,
): (signal: AbortSignal) => Promise<string | null> {
  const { wireCall, terminalMessage, modelCallObserver, userId, runId, recordUsage } = input;
  const { target, context, options, shortTrailingCache } = wireCall;

  return async (signal: AbortSignal): Promise<string | null> => {
    if (signal.aborted) return null;
    const nextContext: Context = {
      ...context,
      messages: [
        ...context.messages,
        terminalMessage,
        { role: "user", content: PROMPT_SUGGESTION_INSTRUCTION, timestamp: Date.now() },
      ],
    };
    const nextReasoning =
      supportsMidConvoEffort(target) && options.reasoning !== undefined ? "low" : options.reasoning;
    const sampleOptions: SimpleStreamOptions = {
      ...options,
      signal,
      maxTokens: PROMPT_SUGGESTION_MAX_TOKENS,
      ...(nextReasoning === undefined ? {} : { reasoning: nextReasoning }),
    };
    const stream = observedPiStream(
      target.models,
      target.model,
      nextContext,
      sampleOptions,
      () => {},
      target.config.callObserver ?? modelCallObserver,
      {
        operationKind: "setup",
        userId,
        runId,
        billing: target.config.billing,
      },
      {
        imageTokens: estimatePiImageTokens,
        recordUsage,
        shortTrailingCache,
      },
    );
    const result = await stream.result();
    if (signal.aborted) return null;
    if (result.stopReason !== "stop" || hasToolCall(result)) return null;
    const text = result.content
      .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("");
    return cleanPromptSuggestion(text);
  };
}

/** Tracks the final wire call and cache usage of a Pi turn to offer a cached side-call sampler. */
export function createPromptSuggestionTracker(meta: {
  onSampler?: (sampler: (signal: AbortSignal) => Promise<string | null>) => void;
  modelCallObserver?: ModelCallObserver;
  userId?: string;
  runId: string;
  recordUsage?: (event: Extract<AgentRuntimeEvent, { type: "usage" }>) => void | Promise<void>;
}) {
  let wireCall: CapturedWireCall | undefined;
  let lastCallCacheTokens = 0;
  return {
    recordUsage(usage: {
      cacheReadTokens?: number | null;
      cacheWriteTokens?: number | null;
      cacheWrite1hTokens?: number | null;
    }) {
      lastCallCacheTokens =
        (usage.cacheReadTokens ?? 0) +
        (usage.cacheWriteTokens ?? 0) +
        (usage.cacheWrite1hTokens ?? 0);
    },
    recordWireCall(call: CapturedWireCall) {
      wireCall = call;
    },
    offer(
      terminalMessage: { role: string } | undefined,
      aborted: boolean,
      pausePending: boolean,
      budgetExceeded: boolean,
      terminatedReply: boolean,
    ) {
      const assistant =
        terminalMessage?.role === "assistant" ? (terminalMessage as AssistantMessage) : undefined;
      if (
        !meta.onSampler ||
        aborted ||
        pausePending ||
        budgetExceeded ||
        terminatedReply ||
        !canBuildPromptSuggestionSampler({
          wireCall,
          terminalMessage: assistant,
          lastCallCacheTokens,
        })
      ) {
        return;
      }
      meta.onSampler(
        buildPromptSuggestionSampler({
          wireCall: wireCall!,
          terminalMessage: assistant!,
          lastCallCacheTokens,
          modelCallObserver: meta.modelCallObserver,
          userId: meta.userId,
          runId: meta.runId,
          recordUsage: meta.recordUsage,
        }),
      );
    },
  };
}
