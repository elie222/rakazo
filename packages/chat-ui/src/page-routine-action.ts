import type { PageRoutineAction, PageRoutinePreview } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { useRef, useState } from "react";

type RunFromPage = PageRoutineAction & { revision: string; clientNonce: string };
type Offer = { name: string; cancel(): void; run(): void };

/** The web and native hosts render their own dialogs and share the same one-shot action. */
export function usePageRoutineConfirmation({
  preview,
  run,
  onStarted,
  onError,
}: {
  preview: (input: PageRoutineAction, signal: AbortSignal) => Promise<PageRoutinePreview>;
  run: (input: RunFromPage, signal: AbortSignal) => Promise<unknown>;
  onStarted: () => void;
  onError: (error: unknown, phase: "preview" | "run") => void;
}) {
  const pending = useRef<AbortSignal | null>(null);
  const [offer, setOffer] = useState<Offer | null>(null);

  async function prepare(input: PageRoutineAction, signal: AbortSignal) {
    if (signal.aborted || pending.current) return;
    pending.current = signal;
    let used = false;
    function release() {
      signal.removeEventListener("abort", release);
      if (pending.current !== signal) return;
      pending.current = null;
      setOffer(null);
    }
    signal.addEventListener("abort", release, { once: true });
    try {
      const { name, revision } = await preview(input, signal);
      if (signal.aborted) return;
      setOffer({
        name,
        cancel() {
          if (used) return;
          used = true;
          release();
        },
        run() {
          if (used || signal.aborted) return;
          used = true;
          setOffer(null);
          void run({ ...input, revision, clientNonce: newClientId() }, signal)
            .then(() => {
              if (!signal.aborted) onStarted();
            })
            .catch((error: unknown) => {
              if (!signal.aborted) onError(error, "run");
            })
            .finally(release);
        },
      });
    } catch (error) {
      release();
      if (!signal.aborted) onError(error, "preview");
    }
  }

  return { prepare, offer };
}
