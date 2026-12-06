import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  isTransientModelError,
  ModelAccountError,
  ModelOutputError,
  TransientModelError,
} from "@rakazo/adapter-kit";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import {
  ClientError,
  MODEL_OUTPUT_LIMIT_ERROR,
  normalizeRunError,
  parseModelFallbackFailure,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { LOCAL_PROVIDER_ID } from "./models/pi-local-provider-id.js";
import { terminalOAuthRefreshErrorMarker } from "./models/pi-oauth.js";
import { isOpenCodeProvider } from "./stream/pi-runtime-stream.js";

export function renewableCredentialFailure(provider: string, error: unknown): Error {
  const category =
    error instanceof ClientError && error.kind === "BAD_REQUEST"
      ? "binding"
      : error instanceof ClientError && error.kind === "SERVICE_UNAVAILABLE"
        ? "unavailable"
        : error instanceof DOMException && error.name === "TimeoutError"
          ? "timeout"
          : "unexpected";
  getLogger().warn("model.credential.renewal_failed", { provider, category });
  return new Error("Could not renew the model credential.");
}

export function failedAssistantMessage(
  model: Pick<AssistantMessage, "api" | "provider"> & { id: string },
  errorMessage: string,
  aborted: boolean,
  partial?: AssistantMessage,
): AssistantMessage & { stopReason: "aborted" | "error" } {
  return {
    role: "assistant",
    content: partial?.content ?? [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: aborted || /abort|cancel/i.test(errorMessage) ? "aborted" : "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

export function assistantText(message: unknown): string {
  if (!message || typeof message !== "object" || !("content" in message)) return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part
        ? String(part.text)
        : "",
    )
    .join("");
}

export function messageHasToolCall(message: unknown): boolean {
  if (!message || typeof message !== "object" || !("content" in message)) return false;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) => !!part && typeof part === "object" && "type" in part && part.type === "toolCall",
  );
}

/** Provider failure. Aborts stay on the existing cancel path. */
export function providerFailureText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  if (!("role" in message) || message.role !== "assistant") return undefined;
  const stopReason =
    "stopReason" in message && typeof message.stopReason === "string"
      ? message.stopReason
      : undefined;
  if (stopReason === "aborted") return undefined;
  const errorMessage =
    "errorMessage" in message &&
    typeof message.errorMessage === "string" &&
    message.errorMessage.trim()
      ? message.errorMessage.trim()
      : undefined;
  const text = assistantText(message).trim();
  if (stopReason === "error") {
    if (errorMessage) return errorMessage;
    if (text) return "The model failed after writing a response.";
    return "The model failed before writing a response.";
  }
  if (stopReason === "length" && !text) {
    return errorMessage || MODEL_OUTPUT_LIMIT_ERROR;
  }
  if (errorMessage && !text) return errorMessage;
  return undefined;
}

function redactJwtText(message: string): string {
  if (!message.includes("eyJ")) return message;
  // Scan each run of token segments once. Trying a match at every "eyJ" inside a long
  // segment repeatedly scans the same suffix when the separator is missing.
  return message.replace(/[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*/g, (candidate) => {
    if (!candidate.includes("eyJ") || !candidate.includes(".")) return candidate;
    const segments = candidate.split(".");
    const kept: string[] = [];
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index]!;
      const start = index + 2 < segments.length ? segment.indexOf("eyJ") : -1;
      if (start < 0 || start + 3 === segment.length) kept.push(segment);
      else {
        kept.push(`${segment.slice(0, start)}[redacted]`);
        index += 2;
      }
    }
    return kept.join(".");
  });
}

export function sanitizeSensitiveText(message: string) {
  return redactJwtText(
    message
      .replace(/sk-or-v1-[a-zA-Z0-9]+/g, "[redacted]")
      .replace(/(?<![A-Za-z0-9])sk-[a-zA-Z0-9_-]+/g, "[redacted]")
      .replace(/Bearer\s+[^\s"',;&]+/gi, "Bearer [redacted]"),
  )
    .replace(/COMPOSIO_API_KEY[=:]?\s*\S+/gi, "COMPOSIO_API_KEY=[redacted]")
    .replace(
      /((?:api[_-]?key|access[_-]?token|password|secret)\s*[=:]\s*)[^\s"',;&]+/gi,
      "$1[redacted]",
    )
    .replace(/((?:auth|authorization)\s*[=:]\s*)(?!Bearer\b)[^\s"',;&]+/gi, "$1[redacted]");
}

export function sanitizeError(message: string) {
  return sanitizeSensitiveText(message);
}

const OPENCODE_SESSION_ERROR = "OpenCode rejected this chat session. Send the message again.";

function looksLikeOpenCodeSessionError(message: string): boolean {
  return (
    /x-opencode-session/i.test(message) ||
    /session\s*(id|header|required|missing|invalid|expired|stale)/i.test(message) ||
    /model is unavailable/i.test(message)
  );
}

/**
 * Endpoints the user or operator runs and configures; a deployment-funded model never uses them.
 */
const OWN_ENDPOINT_PROVIDERS = new Set([OPENAI_COMPATIBLE_PROVIDER_ID, LOCAL_PROVIDER_ID]);

/**
 * One classification for retries, reporting and the run error view. A failure the view
 * attributes to the user's provider account, key, plan or model choice, or to the model's own
 * unusable output, is not a server fault. Anything it cannot place stays a plain error.
 * `provider` served `error`; `primaryProvider` served the first model of a fallback chain.
 * `failedAfterAccepting`: `provider` answered the request with a success status, then failed.
 */
export function modelFailure(
  error: string,
  message: string,
  {
    provider,
    primaryProvider,
    failedAfterAccepting = false,
  }: { provider: string; primaryProvider: string; failedAfterAccepting?: boolean },
): Error {
  // When every model failed, the run is only as clear as its least explained failure: an
  // unexplained part stays a server error, and a part the user must fix outranks bad output,
  // which outranks one that clears on its own. Skipped backups never ran, so they do not count.
  const fallback = parseModelFallbackFailure(message);
  const failures = fallback
    ? [
        modelFailureClass(fallback.primaryError, fallback.primaryError, primaryProvider),
        ...fallback.backups
          .filter((item) => item.status === "failed")
          .map((item) => modelFailureClass(item.reason, item.reason, item.provider)),
      ]
    : [modelFailureClass(error, message, provider, failedAfterAccepting)];
  const Failure = MODEL_FAILURE_RANK[Math.max(...failures)] ?? Error;
  return new Failure(message);
}

/** Least to most severe; a server fault (plain Error) is last. */
const MODEL_FAILURE_RANK = [TransientModelError, ModelOutputError, ModelAccountError, Error];

function modelFailureClass(
  error: string,
  message: string,
  provider: string,
  failedAfterAccepting = false,
): number {
  const { kind, recovery, status } = normalizeRunError(message);
  // Output diagnostics can quote generated text that looks like a timeout.
  if (kind === "output") return MODEL_FAILURE_RANK.indexOf(ModelOutputError);
  // OpenCode drops chat sessions on its side; the next send opens a new one.
  if (isTransientModelError(error) || message === OPENCODE_SESSION_ERROR)
    return MODEL_FAILURE_RANK.indexOf(TransientModelError);
  // A refresh token the provider no longer accepts; the credential is already retired.
  if (terminalOAuthRefreshErrorMarker(message))
    return MODEL_FAILURE_RANK.indexOf(ModelAccountError);
  if (kind || recovery) return MODEL_FAILURE_RANK.indexOf(ModelAccountError);
  // The user's own endpoint refused a request its model or settings cannot take. On a named
  // provider the same rejection more likely means Rakazo built the request wrong.
  if ((status === 400 || status === 422) && OWN_ENDPOINT_PROVIDERS.has(provider))
    return MODEL_FAILURE_RANK.indexOf(ModelAccountError);
  // The user's own endpoint took the request, then reported a failure of its own in the reply
  // with no status to place it: nothing Rakazo sent was refused, and another try can succeed.
  if (failedAfterAccepting && status === undefined && OWN_ENDPOINT_PROVIDERS.has(provider))
    return MODEL_FAILURE_RANK.indexOf(TransientModelError);
  return MODEL_FAILURE_RANK.indexOf(Error);
}

export function sanitizeProviderError(provider: string, message: string): string {
  const sanitized = sanitizeError(message);
  if (isOpenCodeProvider(provider) && looksLikeOpenCodeSessionError(sanitized)) {
    return OPENCODE_SESSION_ERROR;
  }
  return sanitized;
}
