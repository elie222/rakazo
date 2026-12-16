// Isolate app-supplied text from the surrounding question and make hidden edits visible.
export function approvalText(text: string) {
  const visible = text.replace(/[\\“”\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    character === "\\" ? "\\\\" : `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );
  return `\u2068${visible}\u2069`;
}
