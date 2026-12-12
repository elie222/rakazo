import { REDACTED_MARKER, redactSecrets } from "@rakazo/core";
import { sanitizeSensitiveText } from "../runtime/pi/pi-runtime-errors.js";

const STRING_LITERAL = /"(?:[^"\\]|\\.)*"/g;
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

type JsonWithRaw = { rawJSON(text: string): unknown };

/**
 * Removes `secrets` from text that may be JSON. JSON is checked value by value after decoding, so
 * a secret written with any escape is found; when one is, the JSON is written again with every
 * other number's exact text kept. Other text is redacted as text.
 */
function escapedForms(secrets: string[]): string[] {
  return [
    ...new Set(
      secrets.flatMap((secret) => {
        const escaped = JSON.stringify(secret).slice(1, -1);
        return [secret, escaped, escaped.replaceAll("/", "\\/")];
      }),
    ),
  ];
}

export function redactJsonText(text: string, secrets: string[]): string {
  const asText = redactSecrets(text, secrets);
  let found = false;
  const redact = (value: string) => {
    const redacted = redactSecrets(value, secrets);
    if (redacted !== value) found = true;
    return redacted;
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
      if (typeof value === "string") return redact(value);
      if (typeof value === "number" && context?.source !== undefined) {
        const source = context.source;
        return redact(source) === source
          ? (JSON as unknown as JsonWithRaw).rawJSON(source)
          : REDACTED_MARKER;
      }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        // Keys that redact alike are numbered, so no value overwrites another.
        const object: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) {
          let name = redact(key);
          for (let n = 2; Object.hasOwn(object, name); n++) name = `${redact(key)} (${n})`;
          object[name] = item;
        }
        return object;
      }
      return value;
    });
  } catch {
    // Text that is not one JSON document may still hold JSON, so each string literal in it is
    // checked after decoding, and the escaped forms JSON writers commonly use are matched too.
    const literals = text.replace(STRING_LITERAL, (literal) => {
      try {
        const value: unknown = JSON.parse(literal);
        return typeof value === "string" && redactSecrets(value, secrets) !== value
          ? JSON.stringify(redactSecrets(value, secrets))
          : literal;
      } catch {
        return literal;
      }
    });
    return redactSecrets(literals, escapedForms(secrets));
  }
  return found ? JSON.stringify(parsed) : asText;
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
