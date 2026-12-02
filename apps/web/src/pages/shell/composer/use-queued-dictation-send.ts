import type { RefObject } from "react";
import { useEffect, useRef, useState } from "react";

/**
 * The automatic send after hands-free dictation. The words must reach the committed draft before
 * `send` reads it, so the send waits one render for the state the dictation just queued, and a
 * dictation that finishes while an earlier send is in flight waits for it. Any edit in the
 * meantime cancels the automatic send. Call it after the composer's reply effect, so a reply
 * armed in the same commit counts as an edit.
 */
export function useQueuedDictationSend({
  sending,
  editRevision,
  send,
}: {
  sending: boolean;
  editRevision: RefObject<number>;
  send: () => Promise<void>;
}) {
  // The due send holds the edit revision the dictation left.
  const [due, setDue] = useState<number | null>(null);
  // The same due revision for send(), which reads it after its own await.
  const queued = useRef<number | null>(null);
  useEffect(() => {
    if (due === null || sending) return;
    setDue(null);
    queued.current = null;
    if (editRevision.current === due) void send();
  }, [due, sending]);
  return {
    /** Sends once the draft at this edit revision is committed, unless it is edited first. */
    queue(revision: number) {
      queued.current = revision;
      setDue(revision);
    },
    /**
     * True, and the automatic send dropped, when a dictation was queued right behind the send
     * made at `revision` and nothing else was edited since: its words join that send's instead.
     */
    takeQueuedAfter(revision: number): boolean {
      if (queued.current !== revision + 1 || editRevision.current !== revision + 1) return false;
      queued.current = null;
      setDue(null);
      return true;
    },
  };
}
