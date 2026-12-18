import { CARD_TITLE_ESCAPED_CHARACTERS, redactSecrets } from "@rakazo/core";
import { MIN_REDACTED_HIDDEN_VALUE_EVERY_RUN } from "../../secrets/vault/vault-redaction.js";

export type Refusal = { ok: false; error: string };

export function refuse(error: string): Refusal {
  return { ok: false, error };
}

/** Providers send omitted optional fields as null or blank; treat those as absent. */
export function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Names reach the card as one line, so a name cannot add lines of its own. */
export function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

const CARD_TITLE_ESCAPED = new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g");

/** A name in a card title, which renders as Markdown: one line, and no links or emphasis. */
export function cardName(value: string): string {
  return singleLine(value).replace(CARD_TITLE_ESCAPED, "\\$&");
}

/** The first given text field a credential of this run would be redacted from, as a refusal. */
export function credentialField(
  fields: Record<string, unknown>,
  secrets: readonly string[],
): string | undefined {
  // A shorter value, such as a command variable set to `dev`, also appears in ordinary words.
  const credentials = secrets.filter(
    (secret) => secret.length >= MIN_REDACTED_HIDDEN_VALUE_EVERY_RUN,
  );
  const field = Object.entries(fields).find(
    ([, value]) => typeof value === "string" && redactSecrets(value, credentials) !== value,
  )?.[0];
  return field ? `${field} cannot contain credentials.` : undefined;
}

/**
 * Tag, zero-width and bidirectional control characters render as nothing on a plain-text card
 * while the child's model still reads them, so the owner could approve text they cannot see.
 */
const INVISIBLE_CHARACTERS =
  /[\u{E0000}-\u{E007F}\u200B-\u200F\u2060-\u2064\u202A-\u202E\u2066-\u2069\uFEFF]/u;

/** The first given text field holding characters the card would not show, as a refusal. */
export function invisibleField(fields: Record<string, string>): string | undefined {
  const field = Object.entries(fields).find(([, value]) => INVISIBLE_CHARACTERS.test(value))?.[0];
  return field ? `${field} contains invisible characters.` : undefined;
}

export function issueMessage(error: {
  issues: Array<{ path: PropertyKey[]; message: string }>;
}): string {
  return error.issues
    .map((issue) =>
      issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
    )
    .join("; ");
}
