import type { AgentRunModel } from "@rakazo/adapter-kit";
import type { RunErrorKind } from "@rakazo/contracts";
import { ClientError, MODEL_REQUEST_LIMIT_ERROR, normalizeRunError } from "@rakazo/core";
import { withChatCompletionsCompatibility } from "../runtime/chat-completions-compat.js";
import { resolveRuntimeModel } from "../runtime/pi/pi-runtime-models.js";
import { reliableModelStream } from "../runtime/pi/stream/pi-runtime-stream.js";
import { withCloudflareAuth } from "./endpoints/cloudflare-ai-gateway.js";
import { MODEL_CONNECT_CHECK_CONTEXT } from "./model-connect-check.prompt.js";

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
  const signal = AbortSignal.any([
    accepted.signal,
    AbortSignal.timeout(MODEL_CONNECT_CHECK_TIMEOUT_MS),
    ...(options.signal ? [options.signal] : []),
  ]);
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
