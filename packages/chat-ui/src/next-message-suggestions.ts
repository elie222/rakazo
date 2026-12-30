export type BotSuggestionOverride = "inherit" | "on" | "off";

export const MAX_NEXT_MESSAGE_SUGGESTION_CHARS = 160;

/**
 * Resolve whether next-message suggestions are enabled (#6509).
 * Off by default; per-bot `"on"` / `"off"` overrides the account default.
 */
export function resolveNextMessageSuggestionEnabled(input: {
  accountDefault?: boolean;
  botOverride?: BotSuggestionOverride | null;
}): boolean {
  if (input.botOverride === "on") return true;
  if (input.botOverride === "off") return false;
  return input.accountDefault ?? false;
}

/**
 * Decide whether a returned suggestion may still be shown in the active composer.
 * Discards late responses when a draft exists, the chat changed, a newer reply arrived,
 * or an `@` / `/` picker is open.
 */
export function shouldAcceptNextMessageSuggestion(input: {
  expectedThreadId: string;
  activeThreadId: string;
  expectedReplyId: string;
  latestReplyId: string;
  composerText: string;
  pickerOpen: boolean;
}): boolean {
  if (input.expectedThreadId !== input.activeThreadId) return false;
  if (input.expectedReplyId !== input.latestReplyId) return false;
  if (input.composerText.length > 0) return false;
  if (input.pickerOpen) return false;
  return true;
}

/**
 * Clean a generated single-line follow-up suggestion for display as faint inline text.
 * Returns null when blank or too long to fit cleanly.
 */
export function normalizeNextMessageSuggestion(
  raw: string | null | undefined,
  maxChars = MAX_NEXT_MESSAGE_SUGGESTION_CHARS,
): string | null {
  if (!raw) return null;
  let cleaned = raw.replace(/\s+/g, " ").trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned || cleaned.length > maxChars) return null;
  return cleaned;
}
