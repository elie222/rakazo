import type { AskQuestion, AskQuestionAnswer, MessageBlock } from "@rakazo/contracts";
import { askSelection } from "./answerable-ask.js";
import { askOptionLetter } from "./ask-kind.js";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

/** What an answer to one question reads as; empty when it was skipped. */
export function questionAnswerLabels(question: AskQuestion, answer: AskQuestionAnswer): string[] {
  return question.options
    .filter((option) => answer.selectedIds.includes(option.id))
    .map((option) => option.label)
    .concat(answer.otherAnswer ?? []);
}

/** A question card as text, with each question's own options lettered under it. */
export function askTextWithOptions(block: AskBlock): string {
  if (!block.questions) return block.text;
  const line = (text: string) => text.replace(/\s+/g, " ").trim();
  return block.questions
    .flatMap((question, index) => [
      `${index + 1}. ${line(question.text)}`,
      ...question.options.map((option, at) => `${askOptionLetter(at)}. ${line(option.label)}`),
    ])
    .join("\n");
}

/** One question of an unsent card. `other` is set while the own-answer field is open. */
export type QuestionDraft = { picked: string[]; other?: string; skipped?: true };
type QuestionCardDraft = { step: number; questions: QuestionDraft[] };

/** The answer a draft holds, or undefined while the question still needs one or a skip. */
export function draftedAnswer(draft: QuestionDraft): AskQuestionAnswer | undefined {
  return draft.skipped ? { selectedIds: [] } : askSelection(draft.picked, draft.other);
}

/** The saved draft of this card; anything that does not fit its questions starts empty. */
export function readQuestionCardDraft(
  saved: string,
  questions: readonly AskQuestion[],
): QuestionCardDraft {
  let stored: Partial<QuestionCardDraft> = {};
  try {
    stored = JSON.parse(saved) ?? {};
  } catch {
    // Nothing saved yet, or not a draft.
  }
  const drafts = Array.isArray(stored.questions) ? stored.questions : [];
  const restored = questions.map((question, index) => {
    const draft = drafts[index];
    return {
      picked: question.options.flatMap(({ id }) =>
        Array.isArray(draft?.picked) && draft.picked.includes(id) ? [id] : [],
      ),
      ...(typeof draft?.other === "string" ? { other: draft.other } : {}),
      ...(draft?.skipped === true ? { skipped: true as const } : {}),
    };
  });
  const step = questions[stored.step ?? 0] ? (stored.step ?? 0) : 0;
  const open = restored.findIndex((draft) => !draftedAnswer(draft));
  return { step: open === -1 ? step : Math.min(step, open), questions: restored };
}
