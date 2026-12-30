import type { AgentRunModel } from "@rakazo/adapter-kit";
import type { ModelTestResult, RunErrorKind } from "@rakazo/contracts";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import {
  anySignal,
  ClientError,
  deadlineSignal,
  MODEL_REQUEST_LIMIT_ERROR,
  normalizeRunError,
  savedThinkingLevel,
} from "@rakazo/core";
import { withChatCompletionsCompatibility } from "../runtime/chat-completions-compat.js";
import { resolveRuntimeModel, thinkingLevelFor } from "../runtime/pi/pi-runtime-models.js";
import { reliableModelStream } from "../runtime/pi/stream/pi-runtime-stream.js";
import { withCloudflareAuth } from "./endpoints/cloudflare-ai-gateway.js";
import {
  MODEL_CONNECT_CHECK_CONTEXT,
  MODEL_TOOL_CHECK_CONTEXT,
} from "./model-connect-check.prompt.js";
import type { StoredModelSecret } from "./model-secret.js";
import { connectionModelSettings } from "./model-settings.js";

/** Keep the provider classification alongside the safe summary, without the provider response. */
export class ModelCheckError extends ClientError {
  constructor(
    readonly probeKind: RunErrorKind,
    message: string,
  ) {
    super("BAD_REQUEST", message);
  }
}

/** Long enough for a cold provider to answer headers, short enough to keep Connect snappy. */
export const MODEL_CONNECT_CHECK_TIMEOUT_MS = 15_000;

/**
 * The check stops at the first accepted response, but providers reserve credit against the
 * requested output ceiling, so keep it small: a key funded for real runs must pass.
 */
const MODEL_CONNECT_CHECK_MAX_TOKENS = 1024;

/** Unlike Connect, wait for the full reply. Only the outcome leaves this check. */
export async function testCompatibleModel(
  secret: Extract<StoredModelSecret, { kind: "openai_compatible" }>,
  modelId: string,
  options: {
    preference?: { modelId: string | null; thinkingLevel: string | null };
    allowPrivateEndpoint?: boolean;
    signal?: AbortSignal;
    fetch?: typeof globalThis.fetch;
  },
): Promise<ModelTestResult> {
  options.signal?.throwIfAborted();
  const provider = OPENAI_COMPATIBLE_PROVIDER_ID;
  const settings = connectionModelSettings(secret, provider, modelId);
  const { models, model, apiKey } = resolveRuntimeModel({
    provider,
    id: modelId,
    baseUrl: secret.baseUrl,
    apiKey: secret.apiKey,
    headers: secret.headers,
    allowPrivateEndpoint: options.allowPrivateEndpoint,
    thinkingLevels: secret.listedModels?.[modelId]?.thinkingLevels,
    ...settings,
    // Pi can add a thinking budget to the requested answer tokens on Messages.
    maxTokens: Math.min(settings.maxTokens ?? Infinity, 2 * MODEL_CONNECT_CHECK_MAX_TOKENS),
  });
  if (!model || model.id !== modelId)
    throw new ClientError("BAD_REQUEST", "Unknown model for that connection");
  const level = thinkingLevelFor(
    model,
    savedThinkingLevel(settings.thinkingLevel, options.preference, modelId),
  );
  const signal = deadlineSignal(MODEL_CONNECT_CHECK_TIMEOUT_MS, options.signal);
  let status: number | undefined;
  const stream = reliableModelStream(
    models,
    model,
    MODEL_TOOL_CHECK_CONTEXT,
    withChatCompletionsCompatibility(model, {
      apiKey,
      signal,
      fetch: options.fetch,
      reasoning: level === "off" ? undefined : level,
      maxRetries: 0,
      maxTokens: MODEL_CONNECT_CHECK_MAX_TOKENS,
      onResponse: (response) => {
        status = response.status;
      },
    }),
    settings.maxTokens,
  );
  // Pi can display partial tool arguments before the provider closes the block.
  let finishedCalls = 0;
  for await (const event of stream) {
    if (event.type === "toolcall_end") finishedCalls++;
  }
  const result = await stream.result();
  options.signal?.throwIfAborted();
  if (signal.aborted) return "timeout";
  if (status === undefined) return "unreachable";
  if (status === 401 || status === 403) return "auth";
  if (status < 200 || status >= 300) return "rejected";
  if (result.stopReason !== "toolUse" && result.stopReason !== "stop") return "incomplete";
  const calls = result.content.filter((part) => part.type === "toolCall");
  if (calls.length !== finishedCalls) return "incomplete";
  const [call] = calls;
  // Pi joins Responses call_id and item id with "|", even when call_id is missing.
  const id = typeof call?.id === "string" ? call.id.trim() : "";
  const callId = model.api === "openai-responses" ? id.split("|", 1)[0]?.trim() : id;
  if (
    calls.length === 1 &&
    callId &&
    callId !== "undefined" &&
    callId !== "null" &&
    call?.name === "noop" &&
    call.arguments?.value === "ok" &&
    Object.keys(call.arguments).length === 1
  )
    return "tool";
  return calls.length || result.content.some((part) => part.type === "text" && part.text.trim())
    ? "reply"
    : "incomplete";
}

/**
 * Failures that every run on this key and model would hit too. Rate limits, outages, and
 * timeouts are left to the run, so a slow or busy provider never blocks a connection.
 */
const BLOCKING_KINDS = new Set(["auth", "access", "model", "key", "credit", "spending"]);

/**
 * Send one minimal agent request and stop as soon as the provider accepts it, so a key without
 * credit, an app-only free tier, a retired model, or one without tool support is refused at
 * connect with the reason runs would show. Anything inconclusive passes.
 */
export async function verifyModelServesAgents(
  config: Pick<
    AgentRunModel,
    "provider" | "id" | "apiKey" | "accountId" | "gatewayId" | "projectId" | "region" | "maxTokens"
  >,
  options: { fetch?: typeof globalThis.fetch; signal?: AbortSignal } = {},
): Promise<void> {
  const { models, model, apiKey } = resolveRuntimeModel(config);
  if (!model || !apiKey) return;
  const accepted = new AbortController();
  const parent = options.signal ? anySignal([accepted.signal, options.signal]) : accepted.signal;
  const signal = deadlineSignal(MODEL_CONNECT_CHECK_TIMEOUT_MS, parent);
  const stream = reliableModelStream(
    models,
    model,
    MODEL_CONNECT_CHECK_CONTEXT,
    withChatCompletionsCompatibility(
      model,
      withCloudflareAuth(config, {
        apiKey,
        signal,
        maxRetries: 0,
        maxTokens: MODEL_CONNECT_CHECK_MAX_TOKENS,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }) ?? {},
    ),
    config.maxTokens,
  );
  // Providers emit `start` only after a successful HTTP response.
  for await (const event of stream) {
    if (event.type === "start") {
      accepted.abort();
      break;
    }
  }
  if (accepted.signal.aborted) return;
  options.signal?.throwIfAborted();
  const result = await stream.result();
  if (result.stopReason !== "error" || !result.errorMessage) return;
  const failure = normalizeRunError(result.errorMessage);
  if (failure.kind === "context")
    throw new ModelCheckError(failure.kind, MODEL_REQUEST_LIMIT_ERROR);
  if (failure.kind && BLOCKING_KINDS.has(failure.kind))
    throw new ModelCheckError(failure.kind, failure.summary);
}
