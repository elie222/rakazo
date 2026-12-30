export const DEFAULT_CHAT_SHORTCUT_TIMEOUT_MS = 30_000;
export const MAX_CHAT_SHORTCUT_TIMEOUT_MS = 300_000;
const MAX_FALLBACK_OUTPUT_CHARS = 4_000;

export interface ChatShortcutRule {
  id: string;
  name: string;
  triggers: readonly string[];
  command: string;
  preApproved: boolean;
  enabled: boolean;
  timeoutMs?: number;
}

export interface ChatShortcutCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type ChatShortcutOutcome =
  | {
      mode: "reply";
      text: string;
    }
  | {
      mode: "fallback";
      prompt: string;
      reason: "timeout" | "exit_code";
    };

/**
 * Normalize an inbound message or trigger for exact shortcut matching:
 * trims surrounding whitespace and ignores case.
 */
export function normalizeShortcutTrigger(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * Validate a chat shortcut definition before saving.
 * Returns a list of validation errors (empty when valid).
 */
export function validateChatShortcutRule(rule: ChatShortcutRule): string[] {
  const errors: string[] = [];
  if (rule.name.trim() === "") {
    errors.push("Shortcut name must not be empty.");
  }
  if (rule.command.trim() === "") {
    errors.push("Shortcut command must not be empty.");
  }
  if (rule.triggers.length === 0) {
    errors.push("Shortcut must define at least one trigger phrase.");
  } else {
    const seen = new Set<string>();
    for (const raw of rule.triggers) {
      const normalized = normalizeShortcutTrigger(raw);
      if (!normalized) {
        errors.push("Shortcut trigger phrases must not be empty.");
        break;
      }
      if (seen.has(normalized)) {
        errors.push(`Duplicate shortcut trigger: ${normalized}`);
        break;
      }
      seen.add(normalized);
    }
  }
  if (rule.timeoutMs !== undefined) {
    if (
      !Number.isSafeInteger(rule.timeoutMs) ||
      rule.timeoutMs <= 0 ||
      rule.timeoutMs > MAX_CHAT_SHORTCUT_TIMEOUT_MS
    ) {
      errors.push(`Shortcut timeoutMs must be between 1 and ${MAX_CHAT_SHORTCUT_TIMEOUT_MS}.`);
    }
  }
  return errors;
}

/**
 * Match an inbound message against enabled chat shortcuts.
 * Only the bot owner's own messages may trigger a shortcut.
 */
export function matchChatShortcut(input: {
  text: string;
  isOwner: boolean;
  shortcuts: readonly ChatShortcutRule[];
}): ChatShortcutRule | null {
  if (!input.isOwner) return null;
  const candidate = normalizeShortcutTrigger(input.text);
  if (!candidate) return null;

  for (const shortcut of input.shortcuts) {
    if (!shortcut.enabled) continue;
    for (const trigger of shortcut.triggers) {
      if (normalizeShortcutTrigger(trigger) === candidate) {
        return shortcut;
      }
    }
  }
  return null;
}

function truncateOutput(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_FALLBACK_OUTPUT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_FALLBACK_OUTPUT_CHARS)}\n[truncated]`;
}

/**
 * Decide whether a shortcut run finishes directly with its stdout
 * or falls back to a normal model run with bounded failure context.
 */
export function resolveChatShortcutOutcome(input: {
  message: string;
  command: string;
  result: ChatShortcutCommandResult;
}): ChatShortcutOutcome {
  const { result } = input;
  if (!result.timedOut && result.exitCode === 0) {
    return {
      mode: "reply",
      text: result.stdout.trim(),
    };
  }

  const reason: "timeout" | "exit_code" = result.timedOut ? "timeout" : "exit_code";
  const statusLine = result.timedOut
    ? "The shortcut command timed out."
    : `The shortcut command exited with code ${result.exitCode ?? "unknown"}.`;
  const parts = [
    `The user sent a chat shortcut message: ${input.message}`,
    `Command: ${input.command}`,
    statusLine,
  ];
  const stdout = truncateOutput(result.stdout);
  const stderr = truncateOutput(result.stderr);
  if (stdout) parts.push(`Stdout:\n${stdout}`);
  if (stderr) parts.push(`Stderr:\n${stderr}`);
  parts.push("Explain what went wrong or help the user retry.");

  return {
    mode: "fallback",
    reason,
    prompt: parts.join("\n\n"),
  };
}
