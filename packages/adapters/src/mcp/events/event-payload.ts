import { redactJsonText, redactSecretsInJsonEscapes } from "@rakazo/core";

/**
 * The event's data as the JSON it is, with `values` hidden in that text and each marker where the
 * text still reads as JSON. Values are found in the whole serialized text, so one that is a whole
 * object is found whole even when a value inside it is one too. Data that will not serialize
 * again, such as nesting past what a call stack holds, gives a placeholder.
 */
export function eventDataJson(data: unknown, values: readonly string[]): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(data);
  } catch (error) {
    if (!(error instanceof RangeError || error instanceof TypeError)) throw error;
    return JSON.stringify({ ok: true });
  }
  if (values.length === 0) return serialized;
  return redactEventPayload(serialized, (text) => redactSecretsInJsonEscapes(text, values));
}

/** Whether `text` parses as JSON. */
function isValidJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/** Whether `text` parses as JSON to a value that carries no quotes: a number, a boolean or null. */
function isBareJsonScalar(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "number" || typeof value === "boolean" || value === null;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/**
 * When hiding a value across JSON syntax breaks JSON structure, wrap the redacted text as a JSON
 * string so the event payload still reads as JSON. Re-hide inside that string in case escaping
 * introduced a match, falling back to a single redacted string if even that does not parse.
 */
function asJsonString(redacted: string, redact: (text: string) => string): string {
  const inQuoted = redactJsonText(JSON.stringify(redacted), redact);
  return redact(inQuoted) === inQuoted && isValidJson(inQuoted)
    ? inQuoted
    : JSON.stringify("[redacted]");
}

/**
 * `payload` with its values hidden, as the JSON it is. A bare scalar is written without the
 * quotes that would carry the marker, so it is redacted as the JSON string its text can be
 * instead: the marker lands quoted there, and the payload still reads as JSON. A scalar nothing
 * hides stays as written. If hiding a value across JSON syntax leaves text that no longer parses
 * as JSON, the redacted text is returned as a JSON string.
 */
export function redactEventPayload(payload: string, redact: (text: string) => string): string {
  if (isBareJsonScalar(payload)) {
    if (redact(payload) === payload) return payload;
    const inQuoted = redactJsonText(JSON.stringify(payload), redact);
    return redact(inQuoted) === inQuoted && isValidJson(inQuoted)
      ? inQuoted
      : JSON.stringify("[redacted]");
  }
  const redacted = redact(redactJsonText(payload, redact));
  if (redacted === payload || !isValidJson(payload) || isValidJson(redacted)) return redacted;
  return asJsonString(redacted, redact);
}
