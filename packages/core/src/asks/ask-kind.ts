import type { MessageBlock } from "@rakazo/contracts";

export function isSecretAskBlock(block: {
  kind: string;
  input?: string;
  approvalEffectId?: string;
}): boolean {
  return block.kind === "ask" && block.input === "secret" && !block.approvalEffectId;
}

/** A conversational question, separate from permission and protected-input requests. */
export function isQuestionAskBlock(block: MessageBlock): boolean {
  return (
    block.kind === "ask" &&
    !isSecretAskBlock(block) &&
    !block.approvalEffectId &&
    !block.instructionUpdate
  );
}

/**
 * Bold and italic emphasis. A character sits against each marker, so the spaced asterisks of
 * `2 ** 3` do not count, and an underscore inside a word, as in `file_name`, cannot open it.
 */
const EMPHASIS =
  /\*\*(?=\S).*?\S\*\*|\*(?=[^*\s])[^*\n]*\*(?![*\w])|(?<![\w_])_(?!_)(?=\S)(?:[^_\n]*\S)?_(?![_\w])/;
/** Inline code, a list item or a heading at the start of a line. */
const STRUCTURE = /`[^`\n]+`|^[ \t]{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]|^[ \t]{0,3}#{1,6}[ \t]/m;

/**
 * Whether a question's detail is drawn as Markdown. The detail is the bot's own words, so Markdown
 * syntax in it means that is how it was written. A detail without any stays exactly as written, as
 * a draft the person is asked to read should. A command, and an approval's detail (a reason over
 * the call's arguments), never renders.
 */
export function askDetailIsMarkdown(block: MessageBlock): boolean {
  if (block.kind !== "ask" || !isQuestionAskBlock(block) || !block.detail) return false;
  return (
    block.detailFormat !== "code" && (EMPHASIS.test(block.detail) || STRUCTURE.test(block.detail))
  );
}

/** The letter a question card shows beside its option at `index`, so a typed "B" means that option. */
export function askOptionLetter(index: number): string {
  return String.fromCharCode(65 + index);
}
