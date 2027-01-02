import { plural, t } from "@lingui/core/macro";

export function responseTimeoutLabel(): string {
  return t`Response timeout`;
}

// Their own context: billing's "# minutes" follows a preposition, which changes its case in Polish.
export function responseTimeoutMinutesLabel(minutes: number): string {
  return t({
    message: plural(minutes, { one: "# minute", other: "# minutes" }),
    context: "response timeout",
  });
}

/** The choice that follows the level above, naming its minutes when it has any. */
export function responseTimeoutDefaultLabel(inherited?: number | null): string {
  if (inherited == null) return t({ message: "Default", context: "response timeout" });
  return t({
    message: plural(inherited, { one: "Default (# minute)", other: "Default (# minutes)" }),
    context: "response timeout",
  });
}
