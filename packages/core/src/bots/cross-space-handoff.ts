export const CROSS_SPACE_HANDOFF_MAX_TEXT_LENGTH = 8_000;

const INTERACTIVE_HANDOFF_TRIGGERS: ReadonlySet<string> = new Set(["user", "follow_up"]);

export interface CrossSpaceHandoffDraftInput {
  trigger: string;
  sourceSpaceId: string;
  targetSpaceId: string;
  targetBotId: string;
  text: string;
  /** Rejected when present so only text ever crosses a Space boundary. */
  attachmentIds?: readonly string[];
  includeHistory?: boolean;
  includeMemory?: boolean;
}

export type CrossSpaceHandoffDraftResult =
  | {
      ok: true;
      draft: {
        sourceSpaceId: string;
        targetSpaceId: string;
        targetBotId: string;
        text: string;
        /** Always false: every cross-space handoff requires explicit per-send confirmation. */
        allowAlways: false;
      };
    }
  | {
      ok: false;
      error:
        | "unattended_run"
        | "same_space"
        | "empty_text"
        | "text_too_long"
        | "non_text_payload_forbidden"
        | "missing_target";
    };

/**
 * Validates and constructs a one-time, text-only cross-space handoff draft.
 * Never allows unattended runs, "Always allow", attachments, memory, or chat history.
 */
export function buildCrossSpaceHandoffDraft(
  input: CrossSpaceHandoffDraftInput,
): CrossSpaceHandoffDraftResult {
  if (!INTERACTIVE_HANDOFF_TRIGGERS.has(input.trigger)) {
    return { ok: false, error: "unattended_run" };
  }
  if (!input.sourceSpaceId || !input.targetSpaceId || !input.targetBotId) {
    return { ok: false, error: "missing_target" };
  }
  if (input.sourceSpaceId === input.targetSpaceId) {
    return { ok: false, error: "same_space" };
  }
  if (
    (input.attachmentIds && input.attachmentIds.length > 0) ||
    input.includeHistory ||
    input.includeMemory
  ) {
    return { ok: false, error: "non_text_payload_forbidden" };
  }
  const text = input.text.trim();
  if (!text) return { ok: false, error: "empty_text" };
  if (text.length > CROSS_SPACE_HANDOFF_MAX_TEXT_LENGTH) {
    return { ok: false, error: "text_too_long" };
  }
  return {
    ok: true,
    draft: {
      sourceSpaceId: input.sourceSpaceId,
      targetSpaceId: input.targetSpaceId,
      targetBotId: input.targetBotId,
      text,
      allowAlways: false,
    },
  };
}

/**
 * Verifies that the owner confirmed the exact text being sent across spaces.
 * Prevents tampering or stale confirmation between drafting and sending.
 */
export function crossSpaceHandoffConfirmationMatches(
  draftText: string,
  confirmedText: string,
): boolean {
  const a = draftText.trim();
  const b = confirmedText.trim();
  return a.length > 0 && a === b;
}
