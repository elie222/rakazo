export type BotFallbackPolicy<T> =
  | { mode: "account" }
  | { mode: "none" }
  | { mode: "custom"; fallbacks: readonly T[] };

/**
 * Resolve the effective ordered fallback model list for a bot.
 * - `"account"` (or unset): inherits the account-wide fallback list.
 * - `"none"`: disables fallbacks so the run fails cleanly instead of downgrading.
 * - `"custom"`: uses only the bot's own ordered fallback list.
 */
export function resolveBotFallbacks<T>(input: {
  policy?: BotFallbackPolicy<T> | null;
  accountFallbacks: readonly T[];
}): T[] {
  const mode = input.policy?.mode ?? "account";
  if (mode === "none") return [];
  if (mode === "custom" && input.policy?.mode === "custom") {
    return [...input.policy.fallbacks];
  }
  return [...input.accountFallbacks];
}
