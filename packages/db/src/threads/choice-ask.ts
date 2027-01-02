import type { AskQuestionAnswer, MessageBlock } from "@rakazo/contracts";
import { AGENT_IMPORT_ASK_ACTION_ID } from "@rakazo/contracts";
import { ClientError, isConversationalRun, isQuestionAskBlock } from "@rakazo/core";
import { SKIPPED_QUESTION } from "./choice-ask.prompt.js";

/**
 * A conversational run's request and earlier answers stay in thread history, so its resumed
 * attempt gets just the answer. A background run's prompt never reaches the thread, so it keeps
 * its instructions and every earlier answer; otherwise the resumed attempt forgets them.
 */
export function resumePrompt(
  run: { trigger: string; prompt: string },
  question: string,
  answer: string,
): string {
  if (isConversationalRun(run.trigger)) return answer;
  return [run.prompt.trim(), `${question.trim()}\nAnswer: ${answer}`].filter(Boolean).join("\n\n");
}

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

/**
 * Every question of a card answered at once: what the card stores, and the numbered answers the bot
 * is given. One answer that does not fit its question refuses them all.
 */
export function questionCardAnswer(
  ask: Extract<MessageBlock, { kind: "ask" }>,
  { answers, clientNonce }: { answers?: AskQuestionAnswer[]; clientNonce?: string },
  checkpoint: string | null | undefined,
) {
  if (!answers) return undefined;
  const questions = isQuestionAskBlock(ask) ? ask.questions : undefined;
  if (!questions || clientNonce || questions.length !== answers.length)
    throw new ClientError("BAD_REQUEST", "Answer or skip every question on the card.");
  const given = questions.map((question, index) => {
    const { selectedIds, otherAnswer } = answers[index]!;
    const selected = question.options.filter((option) => selectedIds.includes(option.id));
    if (
      selected.length !== selectedIds.length ||
      (!question.multiple && selected.length + (otherAnswer ? 1 : 0) > 1)
    )
      throw new ClientError("BAD_REQUEST", "Pick from the options offered for each question.");
    return { selected, otherAnswer };
  });
  const text = (label: (option: { id: string; label: string }) => string, skipped: string) =>
    given
      .map(({ selected, otherAnswer }, index) => {
        const labels = selected.map(label).concat(otherAnswer ?? []);
        return `${index + 1}. ${labels.join(", ") || skipped}`;
      })
      .join("\n");
  return {
    stored: { answers, answer: text((option) => option.label, "Skipped") },
    prompt: text((option) => resumeChoiceLabel(option, checkpoint), SKIPPED_QUESTION),
  };
}
