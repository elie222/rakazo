import type { AskQuestionAnswer, MessageBlock } from "@rakazo/contracts";
import { AGENT_IMPORT_ASK_ACTION_ID } from "@rakazo/contracts";
import { ClientError, isQuestionAskBlock, questionAnswerLabels } from "@rakazo/core";
import { SKIPPED_QUESTION } from "./choice-ask.prompt.js";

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
 * Every question of a card answered at once: what the card stores, how it reads as text, and what
 * the bot is given. One answer that does not fit its question refuses them all.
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
  const parts = questions.map((question, index) => {
    const answer = answers[index]!;
    const selected = question.options.filter((option) => answer.selectedIds.includes(option.id));
    const given = selected.length + (answer.otherAnswer ? 1 : 0);
    if (selected.length !== answer.selectedIds.length || (!question.multiple && given > 1))
      throw new ClientError("BAD_REQUEST", "Pick from the options offered for each question.");
    const lines = selected
      .map((option) => `Selected choice ${option.id}: ${resumeChoiceLabel(option, checkpoint)}`)
      .concat(answer.otherAnswer ? [`Other: ${answer.otherAnswer}`] : []);
    return {
      answer: { ...answer, selectedIds: selected.map((option) => option.id) },
      text: `${index + 1}. ${questionAnswerLabels(question, answer).join(", ") || "Skipped"}`,
      prompt: [`${index + 1}. ${question.text}`, ...(given ? lines : [SKIPPED_QUESTION])].join(
        "\n",
      ),
    };
  });
  return {
    answers: parts.map((part) => part.answer),
    text: parts.map((part) => part.text).join("\n"),
    prompt: parts.map((part) => part.prompt).join("\n"),
  };
}
