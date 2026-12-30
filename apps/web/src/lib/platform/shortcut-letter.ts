/** A character that is neither ASCII nor Latin, as other scripts' layouts type them. */
const OTHER_SCRIPT = /[^ -~\p{Script=Latin}]/u;

/**
 * The lower-case key of a letter chord. A layout without Latin letters, such as Russian or Greek,
 * reports its own characters, so there a letter key counts as the QWERTY letter in that position.
 */
export function shortcutLetter(event: Pick<KeyboardEvent, "key" | "code">) {
  // Autofill sends a keydown without a key.
  const key = event.key ?? "";
  const position = OTHER_SCRIPT.test(key) ? /^Key([A-Z])$/.exec(event.code)?.[1] : undefined;
  return (position ?? key).toLowerCase();
}
