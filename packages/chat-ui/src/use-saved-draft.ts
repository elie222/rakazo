import { useState } from "react";

/**
 * Saves a draft. When a save fails and the stored text has changed since, it may have been stored
 * with only its answer lost, so it is sent once more: the server accepts text it already holds and
 * refuses to replace anyone else's.
 */
export async function saveDraft<Saved>(
  startedFrom: string,
  send: () => Promise<Saved>,
  readStored: () => Promise<string | undefined>,
): Promise<Saved> {
  try {
    return await send();
  } catch (error) {
    const stored = await readStored();
    if (stored === undefined || stored === startedFrom) throw error;
    return send();
  }
}

/**
 * Text typed over a saved text. Untouched text follows the saved one; typed text stays, and
 * remembers the saved text it started from, so a newer one is a conflict to settle, never
 * silently replaced.
 */
export function useSavedDraft(saved: string) {
  const [typed, setTyped] = useState<{ text: string; startedFrom: string } | null>(null);
  const draft = typed && typed.text !== saved ? typed : null;
  // Once saved, by anyone, it is no longer a draft that a newer text could bring back.
  if (typed && !draft) setTyped(null);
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
