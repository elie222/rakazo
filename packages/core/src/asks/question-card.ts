import type { MessageBlock } from "@rakazo/contracts";
import { askOptionLetter } from "./ask-kind.js";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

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
