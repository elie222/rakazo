const PREFERRED_SUMMARY_KEYS = [
  "command",
  "cmd",
  "CommandLine",
  "path",
  "filePath",
  "file",
  "url",
  "query",
  "name",
] as const;

export const DEFAULT_STEP_SUMMARY_MAX_CHARS = 120;
export const DEFAULT_STEP_DETAIL_MAX_CHARS = 4_000;
export const DEFAULT_ASK_RECAP_MAX_CHARS = 400;

function collapseAndTruncate(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxChars - 3))}...`;
}

/**
 * Produce a concise one-line input summary (command, file path, URL, or query)
 * for an individual tool-step row (#7990).
 */
export function summarizeToolStepInput(
  args: unknown,
  maxChars = DEFAULT_STEP_SUMMARY_MAX_CHARS,
): string {
  if (typeof args === "string") return collapseAndTruncate(args, maxChars);
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";

  const record = args as Record<string, unknown>;
  for (const key of PREFERRED_SUMMARY_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return collapseAndTruncate(value, maxChars);
    }
  }
  try {
    return collapseAndTruncate(JSON.stringify(record), maxChars);
  } catch {
    return "";
  }
}

/**
 * Bound tool input or output text returned on demand when a step row is expanded.
 */
export function formatStepDetailPreview(
  text: string,
  maxChars = DEFAULT_STEP_DETAIL_MAX_CHARS,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: text.slice(0, maxChars),
    truncated: true,
  };
}

/**
 * Normalize an optional short recap shown above an `ask_user` question card.
 */
export function normalizeAskRecap(
  recap: string | null | undefined,
  maxChars = DEFAULT_ASK_RECAP_MAX_CHARS,
): string | undefined {
  if (!recap) return undefined;
  const trimmed = recap.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 3))}...`;
}
