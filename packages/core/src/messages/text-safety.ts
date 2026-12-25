/**
 * The invisible characters that reorder text: bidi embeddings, overrides and isolates, plus the
 * left/right marks and the Arabic letter mark. A name that carries one renders in an order its
 * reader did not write, so a sender can make "Alice" draw as "Bob" — in a thread, on an approval
 * card, or inside a prompt's framing. Zero-width joiners stay: emoji and joined scripts need them.
 */
const DIRECTIONAL_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** Drop directional controls so stored and displayed text keeps the order it was written in. */
export function stripDirectionalControls(value: string): string {
  return value.replace(DIRECTIONAL_CONTROLS, "");
}

// Controls, invisible format characters and line separators.
const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

// Line breaks and tabs, emoji and script joiners, the three right-to-left marks, and the Arabic and
// Syriac number and abbreviation signs, which draw a glyph of their own.
const READABLE_CHARACTERS =
  "\n\t\u200C\u200D\u200E\u200F\u061C\u0600\u0601\u0602\u0603\u0604\u0605\u06DD\u070F\u0890\u0891\u08E2";

/** Draws each hidden character not in `keep` as `\u{…}`, for display only. */
export function markHiddenCharacters(value: string, keep = READABLE_CHARACTERS): string {
  return value.replace(HIDDEN_CHARACTERS, (character, at: number) =>
    keep.includes(character) ||
    (keep.includes("\n") && character === "\r" && value[at + 1] === "\n")
      ? character
      : `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );
}
