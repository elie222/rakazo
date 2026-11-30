import { redactJsonText, redactSecretsInJsonEscapes } from "@rakazo/core";

/**
 * The event's data as the JSON it is, with `values` hidden in that text and each marker where the
 * text still reads as JSON. Values are found in the whole serialized text, so one that is a whole
 * object is found whole even when a value inside it is one too. Data that will not serialize
 * again, such as nesting past what a call stack holds, gives a placeholder.
 */
export function eventDataJson(data: unknown, values: readonly string[]): string {
  try {
    const serialized = JSON.stringify(data);
    if (values.length === 0) return serialized;
    return redactEventPayload(serialized, (text) => redactSecretsInJsonEscapes(text, values));
  } catch {
    return JSON.stringify({ ok: true });
  }
}

/** Whether `text` parses as JSON to a value that carries no quotes: a number, a boolean or null. */
function isBareJsonScalar(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "number" || typeof value === "boolean" || value === null;
  } catch {
    return false;
  }
}

/**
 * `payload` with its values hidden, as the JSON it is. A bare scalar is written without the
 * quotes that would carry the marker, so it is redacted as the JSON string its text can be
 * instead: the marker lands quoted there, and the payload still reads as JSON. A scalar nothing
 * hides stays as written.
 */
export function redactEventPayload(payload: string, redact: (text: string) => string): string {
  if (!isBareJsonScalar(payload)) return redactJsonText(payload, redact);
  const quoted = JSON.stringify(payload);
  const inQuoted = redactJsonText(quoted, redact);
  return inQuoted === quoted ? redactJsonText(payload, redact) : inQuoted;
}
