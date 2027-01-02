import type { MessageBlock } from "@rakazo/contracts";

/** Undo empties the checklist as well as marking it, so older clients hide it too. */
export function isRetiredImportSetup(block: MessageBlock): boolean {
  return block.kind === "import_setup" && (block.undone === true || block.items.length === 0);
}

// Whitespace and invisible format characters (zero-width space/joiners, bidi marks, BOM).
const INVISIBLE_TEXT = /^[\s\p{Cf}]+$/u;

/** True when a text block has at least one character and none of them is visible. */
export function isInvisibleTextBlock(block: MessageBlock): boolean {
  return block.kind === "text" && block.text.length > 0 && INVISIBLE_TEXT.test(block.text);
}

export function isToolActivityBlock(block: MessageBlock): boolean {
  return (
    block.kind === "steps" ||
    block.kind === "thinking" ||
    (block.kind === "progress" && block.activity === true)
  );
}
