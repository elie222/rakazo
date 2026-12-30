export interface AutomaticAppCardSettingInput {
  /** Account-level default for automatic app cards; defaults to false (opt-in). */
  accountDefault?: boolean;
  /** Optional per-routine override when the card originates from a routine run. */
  routineOverride?: boolean | null;
}

export interface ShouldEmitAppCardInput extends AutomaticAppCardSettingInput {
  /** Approval cards must remain visible regardless of automatic app-card preference. */
  isApproval?: boolean;
  /** Actionable question cards must remain visible regardless of preference. */
  isQuestion?: boolean;
  /** App views explicitly requested by the user remain visible. */
  explicitlyRequested?: boolean;
}

/**
 * Resolve whether automatic MCP app cards should be fetched and posted in chat.
 * Per-routine overrides win over the account default, which is off unless opted in.
 */
export function resolveShowAutomaticAppCards(input: AutomaticAppCardSettingInput): boolean {
  if (typeof input.routineOverride === "boolean") {
    return input.routineOverride;
  }
  return input.accountDefault ?? false;
}

/**
 * Decide whether to fetch/post an app card for a tool call (#7467).
 * Actionable prompts (approvals, questions) and explicitly requested views always emit.
 */
export function shouldEmitAppCard(input: ShouldEmitAppCardInput): boolean {
  if (input.isApproval || input.isQuestion || input.explicitlyRequested) {
    return true;
  }
  return resolveShowAutomaticAppCards(input);
}
