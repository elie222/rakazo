import { containsSecret, looksLikeCredential } from "@rakazo/core";
import { readCodeModeActivity } from "@rakazo/db";
import { MIN_REDACTED_HIDDEN_VALUE_EVERY_RUN } from "../secrets/vault/vault-redaction.js";

type Script = { code: string; connectorTools?: Record<string, string> };

/** The code with its quoted pieces joined and its character escapes read, as running it would. */
function plainCode(code: string): string {
  return code
    .replace(/["'`]\s*\+\s*["'`]/g, "")
    .replace(
      /\\x([\da-f]{2})|\\u([\da-f]{4})|\\u\{([\da-f]+)\}|%([\da-f]{2})|\\([^\w\s])/gi,
      (_match, x, u, point, percent, char) =>
        char ?? String.fromCharCode(Number.parseInt(x ?? u ?? point ?? percent, 16)),
    );
}

/** The code as written, as running it would read it, and its base64 and hex pieces decoded. */
function readingsOf(code: string): string[] {
  const plain = plainCode(code);
  const encoded = [...new Set(plain.match(/[\w+/-]{8,}/g))].map((text) => text.replace(/^0x/i, ""));
  const decoded = (["base64", "hex"] as const).map((encoding) =>
    encoded.map((text) => Buffer.from(text, encoding).toString()).join("\n"),
  );
  return [code, plain, ...decoded];
}

const lettersAndDigits = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * Prepares the values a run loaded once, to ask of any number of scripts whether one holds a
 * value: as written, joined, escaped, or in base64 or hex. A value split some other way is found by
 * its letters and digits alone, unless those are so few that ordinary code would match them.
 */
export function secretFinder(secrets: string[]): (script: Script) => boolean {
  const bare = secrets
    .map(lettersAndDigits)
    .filter((value) => value.length >= MIN_REDACTED_HIDDEN_VALUE_EVERY_RUN);
  return (script) => {
    const readings = readingsOf(script.code);
    return (
      containsSecret([readings, script.connectorTools ?? null], secrets) ||
      containsSecret(readings.map(lettersAndDigits), bare)
    );
  };
}

/** A script's source to show, or null when it holds a known kind of credential. */
export function visibleSource(code: string | null): string | null {
  return code && !readingsOf(code).some(looksLikeCredential) ? code : null;
}

export async function visibleCodeModeActivity(...args: Parameters<typeof readCodeModeActivity>) {
  const entries = await readCodeModeActivity(...args);
  return entries.map((entry) => ({ ...entry, source: visibleSource(entry.source) }));
}
