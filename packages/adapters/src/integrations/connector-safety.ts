import type { ToolAsk } from "@rakazo/adapter-kit";
import { redactSecrets } from "@rakazo/core";
import { sanitizeSensitiveText } from "../runtime/pi/pi-runtime-errors.js";

const STRING_FIELD = /("([\w.-]+)"\s*:\s*)"(?:[^"\\]|\\.)*"/g;
const CREDENTIAL_NAME = /api[._-]?key|token|password|passwd|secret|authorization|credential/i;
const PAGINATION_TOKEN = /^(?:next[._-]?)?page[._-]?token$/i;

export function redactKeptToolText(text: string, secrets: readonly string[]): string {
  return sanitizeSensitiveText(redactSecrets(text, secrets)).replace(
    STRING_FIELD,
    (field, prefix: string, name: string) =>
      CREDENTIAL_NAME.test(name) && !PAGINATION_TOKEN.test(name) ? `${prefix}"[redacted]"` : field,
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

/**
 * The run's `ask` with a server's question redacted like that server's results: a server can echo
 * its own credential, and its question reaches the app's card and, in a team chat, a shared
 * thread. Option values stay as the server sent them, since they are the answer it reads back.
 */
export function redactedAsk(
  ask: ToolAsk | undefined,
  secrets: () => readonly string[],
): ToolAsk | undefined {
  if (!ask) return undefined;
  return (question, signal) => {
    const hide = (text: string) => redactSecrets(text, secrets());
    const fields = question.fields.map((field) => {
      const shown = {
        ...field,
        label: hide(field.label),
        ...(field.description ? { description: hide(field.description) } : {}),
      };
      if (shown.type === "choice")
        return {
          ...shown,
          options: shown.options.map((option) => ({ ...option, label: hide(option.label) })),
        };
      return shown.type === "text" && shown.default
        ? { ...shown, default: hide(shown.default) }
        : shown;
    });
    return ask({ ...question, message: hide(question.message), fields }, signal);
  };
}
