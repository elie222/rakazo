import type { PageRoutineAction, PageRoutinePreview } from "@rakazo/contracts";
import { isServerUnreachable, isUnreadableResponse, newClientId } from "@rakazo/core";
import { useRef, useState } from "react";

type RunFromPage = PageRoutineAction & { revision: string; clientNonce: string };
type Offer = { name: string; retry: boolean; cancel(): void; run(): void };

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
      const payload = { ...input, revision, clientNonce: newClientId() };
      function show(retry: boolean) {
        let used = false;
        setOffer({
          name,
          retry,
          cancel() {
            if (used) return;
            used = true;
            release();
          },
          run() {
            if (used || signal.aborted) return;
            used = true;
            setOffer(null);
            void run(payload, signal).then(
              () => {
                if (!signal.aborted) {
                  release();
                  onStarted();
                }
              },
              (error: unknown) => {
                if (signal.aborted) return;
                // Either way the run may have started, so Try again keeps the same nonce.
                if (isServerUnreachable(error) || isUnreadableResponse(error)) {
                  show(true);
                } else {
                  release();
                  onError(error, "run");
                }
              },
            );
          },
        });
      }
      show(false);
    } catch (error) {
      release();
      if (!signal.aborted) onError(error, "preview");
    }
  }

  return { prepare, offer };
}
