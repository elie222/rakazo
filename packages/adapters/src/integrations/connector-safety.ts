import type { ConnectorErrorReason, ConnectorEvent } from "@rakazo/adapter-kit";
import { isAbortError, isTimeoutError, redactSecrets } from "@rakazo/core";
import { sanitizeSensitiveText } from "../runtime/pi/pi-runtime-errors.js";

const STRING_FIELD = /("([\w.-]+)"\s*:\s*)"(?:[^"\\]|\\.)*"/g;
const ESCAPED_STRING_FIELD =
  /(\\"([\w.-]+)\\"\s*:\s*)\\"(?:[^"\\]|\\(?:[^"\\]|\\(?:\\["\\]|[^"\\])))*\\"/g;
const CREDENTIAL_NAME = /api[._-]?key|token|password|passwd|secret|authorization|credential/i;
// A bare continuation token stays hidden: Microsoft's sign-in uses that name.
const PAGINATION_TOKEN =
  /^(?:next|next[._-]?continuation|(?:next[._-]?)?(?:page|pagination))[._-]?token$/i;

function isRedactedCredentialField(name: string): boolean {
  return CREDENTIAL_NAME.test(name) && !PAGINATION_TOKEN.test(name);
}

export function redactKeptToolText(text: string, secrets: readonly string[]): string {
  const sanitized = sanitizeSensitiveText(redactSecrets(text, secrets)).replace(
    STRING_FIELD,
    (field, prefix: string, name: string) =>
      isRedactedCredentialField(name) ? `${prefix}"[redacted]"` : field,
  );
  if (!sanitized.includes('\\"')) return sanitized;
  return sanitized.replace(ESCAPED_STRING_FIELD, (field, prefix: string, name: string) =>
    isRedactedCredentialField(name) ? `${prefix}\\"[redacted]\\"` : field,
  );
}

export function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  return AbortSignal.any(signals.filter((signal): signal is AbortSignal => Boolean(signal)));
}

/** The error's message, or for one without (e.g. a happy-eyeballs AggregateError) what its
 * inner errors, cause, name or code say, so a failure never reads as an empty string. */
function errorMessage(error: unknown, depth = 0): string {
  if (!(error instanceof Error)) return String(error) || "unknown error";
  if (error.message) return error.message;
  if (depth < 3) {
    const inner = error instanceof AggregateError ? error.errors[0] : error.cause;
    if (inner !== undefined) return errorMessage(inner, depth + 1);
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number"
    ? `${error.name} ${code}`
    : `${error.name} without a message`;
}

export function sanitizeConnectorError(error: unknown, secrets: string[] = []): string {
  const message = errorMessage(error);
  return redactSecrets(
    message
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/trg_(?:live|test)_[A-Za-z0-9_-]+/g, "[redacted]"),
    secrets,
  ).slice(0, 2_000);
}

const NETWORK_UNAVAILABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
]);

function classifyStatusCode(status: number): ConnectorErrorReason | undefined {
  if (status === 401) return "auth_required";
  if (status === 403) return "permission_denied";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status < 600) return "unavailable";
  if (status >= 400 && status < 500) return "invalid_request";
  // JSON-RPC / MCP error codes
  if (status === -32001) return "timeout";
  if (status === -32600 || status === -32601 || status === -32602) return "invalid_request";
  if (status === -32603) return "unavailable";
  return undefined;
}

export function connectorError(
  reason: ConnectorErrorReason,
  message: string,
): Extract<ConnectorEvent, { type: "error" }> {
  return { type: "error", reason, message };
}

export function connectorThrownError(
  error: unknown,
  secrets: string[] = [],
): Extract<ConnectorEvent, { type: "error" }> {
  return connectorError(classifyConnectorError(error), sanitizeConnectorError(error, secrets));
}

/** Classifies a thrown connector error into a low-cardinality reason safe for telemetry logs. */
export function classifyConnectorError(error: unknown, depth = 0): ConnectorErrorReason {
  if (isTimeoutError(error)) return "timeout";
  if (isAbortError(error)) return "aborted";
  if (error && typeof error === "object") {
    const candidate = error as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      cause?: unknown;
    };
    for (const raw of [candidate.status, candidate.statusCode, candidate.code]) {
      if (typeof raw === "number") {
        const classified = classifyStatusCode(raw);
        if (classified) return classified;
      }
    }
    if (typeof candidate.code === "string") {
      if (candidate.code === "ETIMEDOUT" || candidate.code.endsWith("_TIMEOUT")) return "timeout";
      if (NETWORK_UNAVAILABLE_CODES.has(candidate.code)) return "unavailable";
    }
    if (depth < 3) {
      const inner = error instanceof AggregateError ? error.errors[0] : candidate.cause;
      if (inner !== undefined) {
        const nested = classifyConnectorError(inner, depth + 1);
        if (nested !== "unknown") return nested;
      }
    }
  }
  return "unknown";
}

export function redactConnectorPayload(value: unknown, secrets: string[]): unknown {
  if (secrets.length === 0) return value;
  try {
    return redactPayloadValue(JSON.parse(JSON.stringify(value)), secrets);
  } catch {
    return { ok: true };
  }
}

function redactPayloadValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactPayloadValue(item, secrets));
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    const serialized = String(value);
    return redactSecrets(serialized, secrets) === serialized ? value : "[redacted]";
  }
  if (typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      redactSecrets(key, secrets),
      redactPayloadValue(item, secrets),
    ]),
  );
}
