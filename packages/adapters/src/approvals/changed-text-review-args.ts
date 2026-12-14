import { instructionUpdateDiff } from "@autobots/core";

/** A long text field the reviewer sees as its changed lines only, as the owner's card shows it. */
export type ReviewedChanges = { changes: string };

export function isReviewedChanges(value: unknown): value is ReviewedChanges {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as Record<string, unknown>).changes === "string"
  );
}

/** Show Auto Review the changed lines of a long prompt or instruction update. */
export function changedTextReviewArgs(
  toolName: string,
  args: Record<string, unknown>,
  currentRoutinePrompt: string | undefined,
  editedRoutinePrompt?: string,
): Record<string, unknown> {
  return reshape(toolName, args, currentRoutinePrompt, editedRoutinePrompt) ?? args;
}

function reshape(
  toolName: string,
  args: Record<string, unknown>,
  currentRoutinePrompt: string | undefined,
  editedRoutinePrompt: string | undefined,
): Record<string, unknown> | undefined {
  if (toolName === "update_bot") {
    const {
      instructions,
      previousInstructions,
      previousInstructionsFromBaseline: _provenance,
      ...rest
    } = args;
    if (typeof instructions !== "string" || typeof previousInstructions !== "string")
      return undefined;
    if (!previousInstructions.trim()) return undefined;
    const changes = changesOf(previousInstructions, instructions);
    return changes && { ...rest, instructions: changes };
  }
  if (toolName === "schedule_update") {
    if (!currentRoutinePrompt?.trim()) return undefined;
    if (editedRoutinePrompt !== undefined) {
      const { promptEdits: _edits, ...rest } = args;
      return {
        ...rest,
        prompt: changesOf(currentRoutinePrompt, editedRoutinePrompt) ?? editedRoutinePrompt,
      };
    }
    if (typeof args.prompt !== "string" || !args.prompt.trim()) return undefined;
    const changes = changesOf(currentRoutinePrompt, args.prompt);
    return changes && { ...args, prompt: changes };
  }
  return undefined;
}

/**
 * The changed lines, only when they are shorter than the new text: an unchanged text would show
 * whole with nothing to judge, and a rewrite as every old line removed and every new one added.
 */
function changesOf(before: string, after: string): ReviewedChanges | undefined {
  const changes = instructionUpdateDiff(before.trim(), after.trim());
  return before.trim() !== after.trim() && changes.length < after.trim().length
    ? { changes }
    : undefined;
}
