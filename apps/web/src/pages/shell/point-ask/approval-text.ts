import { markHiddenCharacters } from "@rakazo/core";

// Isolate app-supplied text from the surrounding question and make hidden edits visible.
export function approvalText(text: string) {
  const escaped = text.replace(/[\\“”]/g, (character) =>
    character === "\\" ? "\\\\" : `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );
  return `\u2068${markHiddenCharacters(escaped, "")}\u2069`;
}
