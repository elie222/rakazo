import { useState } from "react";

/**
 * Text typed over a saved text. Untouched text follows the saved one; typed text stays, and
 * remembers the saved text it started from, so a newer one is a conflict to settle, never
 * silently replaced.
 */
export function useSavedDraft(saved: string) {
  const [typed, setTyped] = useState<{ text: string; startedFrom: string } | null>(null);
  const draft = typed && typed.text !== saved ? typed : null;
  return {
    text: draft?.text ?? saved,
    touched: draft !== null,
    startedFrom: draft?.startedFrom ?? saved,
    conflict: draft !== null && draft.startedFrom !== saved,
    type(text: string) {
      setTyped(text === saved ? null : { text, startedFrom: draft?.startedFrom ?? saved });
    },
    /** Keeps the typed text over the newer saved one. */
    keep() {
      setTyped((now) => now && { ...now, startedFrom: saved });
    },
    discard() {
      setTyped(null);
    },
  };
}
