// Hebrew, Arabic and the other right-to-left scripts, with their presentation forms.
const RTL_LETTER =
  /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

const FIRST_LETTER = /\p{L}/u;

/** True when `text` contains at least one letter from a right-to-left script. */
export function containsRtlLetter(text: string): boolean {
  return RTL_LETTER.test(text);
}

/** True when the first letter in `text` belongs to a right-to-left script. */
export function isRtlText(text: string): boolean {
  return RTL_LETTER.test(FIRST_LETTER.exec(text)?.[0] ?? "");
}

const LETTERS = /\p{L}/gu;

/**
 * Direction for mixed-script text whose paragraph direction should follow its majority script.
 * `dir="auto"` follows the first letter, so an Arabic sentence opening with a Latin label, number
 * or URL is laid out LTR and its segments reorder. Majority RTL pins `rtl`; anything else keeps
 * `auto`, so first-letter resolution still decides balanced and LTR-majority text. Only letters
 * vote: digits and punctuation inside the RTL ranges (Arabic-Indic digits, for one) are not script.
 */
export function majorityDirection(text: string): "rtl" | "auto" {
  const letters = text.match(LETTERS) ?? [];
  const rtl = letters.filter((letter) => RTL_LETTER.test(letter)).length;
  if (rtl === 0) return "auto";
  return rtl > letters.length - rtl ? "rtl" : "auto";
}

/**
 * Reading direction of a table, taken from the first letter of its header row
 * (falling back to the first body row that contains a letter when headers are
 * punctuation or numbers).
 */
export function tableTextDirection(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): "rtl" | "ltr" {
  const headerText = headers.join(" ");
  if (FIRST_LETTER.test(headerText)) return isRtlText(headerText) ? "rtl" : "ltr";
  for (const row of rows) {
    const rowText = row.join(" ");
    if (FIRST_LETTER.test(rowText)) return isRtlText(rowText) ? "rtl" : "ltr";
  }
  return "ltr";
}
