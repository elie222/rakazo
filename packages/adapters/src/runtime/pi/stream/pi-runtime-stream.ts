import { randomUUID } from "node:crypto";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  Models,
  ModelsSimpleStreamOptions,
  ProviderHeaders,
} from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import {
  cancelResponseBody,
  isAbortError,
  parseRetryAfter,
  readBoundedJsonResponse,
  requestDeadline,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { Dispatcher } from "undici";
import { createNodeFetchDispatcher } from "../../../network/proxy-dispatcher.js";
import { fetchPairedWithDispatcher, isNodeFetch } from "../../../network/undici-fetch.js";
import { CODEX_RESIDENCY_HEADER, codexComputeResidency } from "../models/model-auth-resolution.js";
import { LOCAL_PROVIDER_ID } from "../models/pi-local-provider-id.js";
import {
  modelStreamIdleTimeoutMs,
  modelStreamMaxRetries,
  modelStreamTimeoutMs,
  operatorMaxTokens,
  resolveCompletionMaxTokens,
} from "../pi-runtime-limits.js";
import { parseDsmlToolCalls } from "./pi-dsml-tool-calls.js";

/** Stable OpenCode affinity id for a bot conversation (and optional nested agent). */
export function conversationSessionId(threadId: string, botId: string, agentId?: string): string {
  return agentId ? `${threadId}:${botId}:${agentId}` : `${threadId}:${botId}`;
}

export function isOpenCodeProvider(provider: string): boolean {
  return provider === "opencode" || provider === "opencode-go";
}

export function isCodexModel(model: Pick<Model<Api>, "api" | "provider">): boolean {
  return model.provider === "openai-codex" || model.api === "openai-codex-responses";
}

/**
 * Only DeepSeek models (on any provider) and custom/local OpenAI chat-completions
 * endpoints can leak raw DeepSeek DSML markup instead of structured tool calls.
 * Scoping recovery avoids promoting quoted untrusted DSML text into tool calls
 * on models that never emit DSML.
 */
export function mayEmitDsmlToolCalls(
  model: Pick<Model<Api>, "api" | "provider"> & Partial<Pick<Model<Api>, "id">>,
): boolean {
  if (model.provider === "deepseek" || model.id?.toLowerCase().includes("deepseek")) {
    return true;
  }
  return (
    (model.provider === OPENAI_COMPATIBLE_PROVIDER_ID || model.provider === LOCAL_PROVIDER_ID) &&
    model.api === "openai-completions"
  );
}

/** Abort reason recorded when a model stream goes silent past the idle bound. */
export const MODEL_STREAM_IDLE_TIMEOUT_MESSAGE = "Model stream idle timeout";

export interface StreamIdleWatchdog {
  signal: AbortSignal;
  /** Re-arms the idle bound; invoke on response headers and each delivered event. */
  ping(): void;
  /** Wraps the provider stream so every delivered event re-arms the idle bound. */
  wrap(stream: AssistantMessageEventStream): AssistantMessageEventStream;
  dispose(): void;
}

/**
 * `timeoutMs` bounds only time-to-headers; after that pi reads the body until it
 * ends or the signal aborts, so silence can stall a run. The watchdog arms only on
 * a 2xx response, keeping time-to-headers and retry backoff outside the idle bound.
 * pi reports any abort as "Request was aborted", so the wrapper relabels it as an
 * idle timeout when the watchdog fired.
 */
export function modelStreamIdleWatchdog(
  upstream: AbortSignal | undefined,
  idleTimeoutMs: number = modelStreamIdleTimeoutMs(),
): StreamIdleWatchdog {
  const controller = new AbortController();
  let timedOut = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onUpstreamAbort = () => controller.abort(upstream?.reason);
  if (upstream?.aborted) controller.abort(upstream.reason);
  else upstream?.addEventListener("abort", onUpstreamAbort, { once: true });

  const arm = () => {
    if (disposed || controller.signal.aborted || idleTimeoutMs === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort(new Error(MODEL_STREAM_IDLE_TIMEOUT_MESSAGE));
    }, idleTimeoutMs);
    timer.unref?.();
  };

  const dispose = () => {
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    upstream?.removeEventListener("abort", onUpstreamAbort);
  };

  // Nothing arms the timer before a successful response's headers land: the
  // pre-headers window is bounded per attempt by timeoutMs and retry backoff
  // by maxRetryDelayMs, so idle budget must not burn there and a retry always
  // starts from a fresh full budget.
  const ping = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    arm();
  };

  const describeTimeout = (message: AssistantMessage): AssistantMessage =>
    timedOut && message.stopReason === "aborted"
      ? {
          ...message,
          stopReason: "error",
          errorMessage: MODEL_STREAM_IDLE_TIMEOUT_MESSAGE,
        }
      : message;

  const rewrite = (event: AssistantMessageEvent): AssistantMessageEvent => {
    if (event.type !== "error") return event;
    const error = describeTimeout(event.error);
    return error === event.error ? event : { type: "error", reason: "error", error };
  };

  return {
    signal: controller.signal,
    ping,
    dispose,
    wrap(inner) {
      class Watched extends AssistantMessageEventStream {
        override async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
          try {
            for await (const event of inner) {
              ping();
              yield rewrite(event);
            }
          } finally {
            dispose();
          }
        }
        override result(): Promise<AssistantMessage> {
          return inner.result().then(describeTimeout).finally(dispose);
        }
      }
      return new Watched();
    },
  };
}

/**
 * Fails a non-2xx body that stays open. The shared idle watchdog stays
 * unarmed: aborting it would skip pi's retry backoff, and a thrown read error
 * is retried like any other transport failure.
 */
function boundRetryableErrorBody(response: Response, idleTimeoutMs: number): Response {
  if (idleTimeoutMs === 0 || response.ok || response.body == null) return response;
  const reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const read = reader.read().then(
        (chunk) => ({ kind: "chunk" as const, chunk }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );
      const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), idleTimeoutMs);
        timer.unref?.();
      });
      const outcome = await Promise.race([read, timeout]);
      clear();
      if (outcome.kind === "timeout") {
        const error = new Error(MODEL_STREAM_IDLE_TIMEOUT_MESSAGE);
        void reader.cancel(error).catch(() => undefined);
        controller.error(error);
        return;
      }
      if (outcome.kind === "error") {
        controller.error(outcome.error);
        return;
      }
      if (outcome.chunk.done) controller.close();
      else controller.enqueue(outcome.chunk.value);
    },
    cancel(reason) {
      clear();
      return reader.cancel(reason);
    },
  });
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

let modelDispatcher: Dispatcher | undefined;

function isBrokenHttp2SessionError(error: unknown, depth = 0): boolean {
  if (depth > 4 || error == null || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown; cause?: unknown };
  const text = `${typeof record.code === "string" ? record.code : ""} ${
    typeof record.message === "string" ? record.message : ""
  }`.toLowerCase();
  if (
    /err_http2_(?:invalid_session|goaway_session|stream_cancel)|session has been destroyed|pending stream has been canceled/.test(
      text,
    )
  ) {
    return true;
  }
  return isBrokenHttp2SessionError(record.cause, depth + 1);
}

// Pi can retry before a body-only cooldown, or drop the body when Retry-After exceeds its limit.
// Leave this wait to the run's retry budget and keep one deadline even when reopening the error.
async function modelCooldownResponse(response: Response, signal: AbortSignal): Promise<Response> {
  let body: { error?: Record<string, unknown> };
  try {
    body = await readBoundedJsonResponse(response.clone(), 64 * 1024, signal);
  } catch {
    // Let usage accounting see the rejection even if cancellation interrupted the body.
    if (signal.aborted) cancelResponseBody(response);
    return response;
  }
  const error = body?.error;
  if (!error) return response;
  // Messages gateways can omit the code and seconds but keep the cooldown and Retry-After.
  const translated =
    error.code === undefined &&
    error.type === "rate_limit_error" &&
    typeof error.message === "string" &&
    /^All credentials for model .+ are cooling down\b/.test(error.message);
  if (error.code !== "model_cooldown" && !translated) return response;
  const seconds = error.reset_seconds;
  const delay = typeof seconds === "number" && Number.isSafeInteger(seconds) ? seconds * 1000 : 0;
  const now = Date.now();
  const after = parseRetryAfter(response.headers.get("retry-after"), now, Infinity) ?? 0;
  // The shared rate-limit parser accepts timestamps up to 13 digits.
  const resetAt = Math.max(now, ...[now + delay, now + after].filter((at) => at < 1e13));
  if (resetAt === now) return response;
  cancelResponseBody(response);
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.set("x-should-retry", "false");
  // A quoted upstream error can block fallback or push the deadline past the display limit.
  return Response.json(
    { error: { code: "model_cooldown", reset_at: resetAt, message: "The model is cooling down." } },
    { status: 429, headers },
  );
}

function modelRequestFetch(
  fetchImpl: ModelsSimpleStreamOptions["fetch"],
  idleTimeoutMs: number,
  streamSignal: AbortSignal,
  provider: string,
  onFetch?: () => void,
): NonNullable<ModelsSimpleStreamOptions["fetch"]> {
  return async (input, init) => {
    // Compatible providers attach a package undici Agent after this wrapper is installed.
    // A request bound for Node's own fetch gets one too: Node's global dispatcher gives each
    // address of a connect only 250 ms. Pair that dispatcher; any other fetch is kept as is.
    const viaNodeFetch =
      !(init && "dispatcher" in init) && isNodeFetch(fetchImpl ?? globalThis.fetch);
    if (viaNodeFetch) modelDispatcher ??= createNodeFetchDispatcher();
    const usedDispatcher = viaNodeFetch ? modelDispatcher : undefined;
    const request = usedDispatcher ? { ...init, dispatcher: usedDispatcher } : init;
    const transport =
      request && "dispatcher" in request
        ? fetchPairedWithDispatcher(fetchImpl)
        : (fetchImpl ?? globalThis.fetch);
    try {
      onFetch?.();
      const response = boundRetryableErrorBody(await transport(input, request), idleTimeoutMs);
      return response.status === 429 && provider === OPENAI_COMPATIBLE_PROVIDER_ID
        ? modelCooldownResponse(response, streamSignal)
        : response;
    } catch (error) {
      if (
        usedDispatcher &&
        modelDispatcher === usedDispatcher &&
        isBrokenHttp2SessionError(error)
      ) {
        modelDispatcher = undefined;
        void bestEffort("close model dispatcher", usedDispatcher.close());
      }
      const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      // The SDK's per-request timer aborts its fetch while the stream's signal is still live.
      // Keep that distinction before the SDK flattens both the error and its cause into text.
      if (
        error instanceof DOMException &&
        isAbortError(error) &&
        requestSignal?.aborted &&
        !streamSignal.aborted
      ) {
        throw new DOMException("Model request timed out", "TimeoutError");
      }
      throw error;
    }
  };
}

// Pi forwards fetch but not timeoutMs to the Google SDK. Share the remaining
// model budget across SDK attempts, then let the idle watchdog own the body.
function googleRequestFetch(
  transport: typeof fetch,
  streamSignal: AbortSignal,
  timeoutMs: number,
): typeof fetch {
  const expires = Date.now() + timeoutMs;
  return async (input, init) => {
    const remaining = expires - Date.now();
    const message = "Model request timed out";
    if (remaining <= 0) throw new Error(message);
    const deadline = requestDeadline(remaining, message);
    const parent = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal = AbortSignal.any([streamSignal, deadline.signal, ...(parent ? [parent] : [])]);
    try {
      return await transport(input, { ...init, signal });
    } finally {
      deadline.dispose();
    }
  };
}

export function reliableModelStream(
  models: Models,
  model: Model<Api>,
  context: Context,
  options: ModelsSimpleStreamOptions | undefined,
  configuredMaxTokens: number | undefined,
  accessToken?: string | (() => string | undefined),
  runStream?: (options: ModelsSimpleStreamOptions) => AssistantMessageEventStream,
  cacheRetention?: ModelsSimpleStreamOptions["cacheRetention"],
  onFetch?: () => void,
): AssistantMessageEventStream {
  const watchdog = modelStreamIdleWatchdog(options?.signal);
  try {
    const request = modelRequestFetch(
      options?.fetch,
      modelStreamIdleTimeoutMs(),
      watchdog.signal,
      model.provider,
      onFetch,
    );
    const preparedOptions = reliableStreamOptions(
      model,
      {
        ...options,
        signal: watchdog.signal,
        fetch:
          model.api === "google-generative-ai" || model.api === "google-vertex"
            ? googleRequestFetch(
                request,
                watchdog.signal,
                options?.timeoutMs ?? modelStreamTimeoutMs(),
              )
            : request,
        // Only a 2xx arms the shared watchdog. Error bodies are bounded by
        // the fetch wrapper where supported; caller hooks still see every status.
        onResponse: (response, requestModel) => {
          if (response.status >= 200 && response.status < 300) watchdog.ping();
          return options?.onResponse?.(response, requestModel);
        },
      },
      configuredMaxTokens,
      accessToken,
      cacheRetention,
    );
    const stream = runStream
      ? runStream(preparedOptions)
      : models.streamSimple(model, context, preparedOptions);
    const guarded = watchdog.wrap(stream);
    if (!mayEmitDsmlToolCalls(model)) return guarded;
    const tools = context.tools?.length ? context.tools : getCurrentTools(context.messages);
    return tools.length > 0 ? parseDsmlToolCalls(guarded, tools) : guarded;
  } catch (error) {
    watchdog.dispose();
    throw error;
  }
}

/** Header names are case-insensitive: any caller-set casing counts as explicit. */
function hasHeader(headers: ProviderHeaders | undefined, name: string): boolean {
  return Object.keys(headers ?? {}).some((key) => key.toLowerCase() === name);
}

export function reliableStreamOptions(
  model: Pick<Model<Api>, "api" | "provider" | "maxTokens" | "reasoning"> &
    Partial<Pick<Model<Api>, "contextWindow">>,
  options?: ModelsSimpleStreamOptions,
  configuredMaxTokens?: number,
  accessToken?: string | (() => string | undefined),
  cacheRetention?: ModelsSimpleStreamOptions["cacheRetention"],
): ModelsSimpleStreamOptions {
  let next: ModelsSimpleStreamOptions = {
    ...options,
    ...(cacheRetention ? { cacheRetention } : {}),
    timeoutMs: options?.timeoutMs ?? modelStreamTimeoutMs(),
    maxRetries: options?.maxRetries ?? modelStreamMaxRetries(),
    maxTokens: resolveCompletionMaxTokens(
      model.maxTokens,
      configuredMaxTokens,
      options?.maxTokens,
      model.reasoning,
      model.contextWindow,
      operatorMaxTokens(model),
    ),
  };

  if (isCodexModel(model)) {
    // Pi cannot fall back after a WebSocket has emitted its start event. Long tool
    // runs then surface abnormal close 1006 as a terminal model error. SSE has
    // bounded network retries and no long-lived connection between tool turns.
    next = { ...next, transport: "sse" };
    // Compute residency routes the Codex backend to the right region. An OAuth
    // refresh can swap the credential after these options are built, so the claim
    // is read in transformHeaders at request time. Explicit headers win.
    const callerTransform = next.transformHeaders;
    next = {
      ...next,
      transformHeaders: (headers) => {
        const residency = codexComputeResidency(
          typeof accessToken === "function" ? accessToken() : accessToken,
        );
        const merged =
          residency && !hasHeader(headers, CODEX_RESIDENCY_HEADER)
            ? { ...headers, [CODEX_RESIDENCY_HEADER]: residency }
            : headers;
        return callerTransform ? callerTransform(merged) : merged;
      },
    };
  }

  // OpenCode Go/Zen require a sticky x-opencode-session header (affinity + some
  // models 400 without it). Pi 0.85.1 does not attach that header on its own.
  if (isOpenCodeProvider(model.provider)) {
    const sessionId = next.sessionId?.trim() || randomUUID();
    next = {
      ...next,
      sessionId,
      headers: {
        "x-opencode-session": sessionId,
        "x-opencode-client": "rakazo",
        ...next.headers,
      },
    };
  }

  return next;
}
