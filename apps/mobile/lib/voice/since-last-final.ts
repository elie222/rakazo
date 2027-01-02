/**
 * The iOS 26 and TinyASR modules repeat every word of their session with each result, while
 * `dictation.ts` adds each final to the words it already holds. Returns what a result adds to
 * the session's last final: empty when it takes live words back, null when it changes nothing.
 */
export function createSinceLastFinal(): (text: string, isFinal: boolean) => string | null {
  let finalized = "";
  let live = false;
  return (text, isFinal) => {
    // A final that rewrites earlier words adds nothing: those were already reported.
    const added = text.startsWith(finalized) ? text.slice(finalized.length).trim() : "";
    if (isFinal) finalized = text;
    if (!added && !live) return null;
    live = !isFinal && added !== "";
    return added;
  };
}
