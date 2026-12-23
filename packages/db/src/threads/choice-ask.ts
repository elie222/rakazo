import type { MessageBlock } from "@rakazo/contracts";
import { AGENT_IMPORT_ASK_ACTION_ID } from "@rakazo/contracts";
import { ClientError, isQuestionAskBlock } from "@rakazo/core";

const CHOICE_ASK_CHECKPOINT_KIND = "choice_ask_v1";

export function choiceAskCheckpoint(actions: Array<{ id: string; label: string }>): string {
  return JSON.stringify({ kind: CHOICE_ASK_CHECKPOINT_KIND, actions });
}

export function resumeChoiceLabel(
  selected: { id: string; label: string },
  checkpoint: string | null | undefined,
): string {
  if (!checkpoint) return selected.label;
  try {
    const parsed = JSON.parse(checkpoint) as {
      kind?: string;
      actions?: Array<{ id?: unknown; label?: unknown }>;
    };
    if (parsed.kind !== CHOICE_ASK_CHECKPOINT_KIND || !Array.isArray(parsed.actions)) {
      return selected.label;
    }
    const offered = parsed.actions.find((action) => action.id === selected.id);
    return typeof offered?.label === "string" && offered.label.length > 0
      ? offered.label
      : selected.label;
  } catch {
    return selected.label;
  }
}

/** The offered options a multi-select answer picked, plus its own text; refuses picks the card does not offer. */
export function multiSelectAnswer(
  ask: Extract<MessageBlock, { kind: "ask" }>,
  choiceIds: string[],
  answer: string,
  spoken: boolean,
) {
  const otherAnswer = answer.trim();
  const selected = ask.actions?.filter(
    (action) => action.id !== AGENT_IMPORT_ASK_ACTION_ID && choiceIds.includes(action.id),
  );
  if (
    !ask.multiple ||
    !isQuestionAskBlock(ask) ||
    spoken ||
    !selected ||
    (!selected.length && !otherAnswer) ||
    selected.length !== choiceIds.length
  )
    throw new ClientError("BAD_REQUEST", "Select one or more of the offered options.");
  return { selected, otherAnswer };
}
