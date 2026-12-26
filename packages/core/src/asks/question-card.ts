import type { AskQuestion, AskQuestionAnswer, MessageBlock } from "@rakazo/contracts";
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
