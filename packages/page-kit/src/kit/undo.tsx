import { useEffect, useState } from "react";
import { useUndo } from "./collection.js";
import { useWords } from "./labels.js";

const UNDO_MS = 8_000;

/** Drawn once by the page: a moment to bring back the record just deleted. */
export function UndoBar() {
  const words = useWords();
  const undo = useUndo();
  const [attempt, setAttempt] = useState<{ target: typeof undo; failed: boolean }>();
  const current = attempt?.target === undo ? attempt : undefined;
  const restoring = !!current && !current.failed;
  useEffect(() => {
    if (!undo || restoring) return;
    const timer = setTimeout(undo.dismiss, UNDO_MS);
    return () => clearTimeout(timer);
  }, [undo, restoring]);
  if (!undo) return null;
  return (
    <div className="rk-undo" role="status">
      {words.t(current?.failed ? "notSaved" : "deleted")}
      <button
        type="button"
        disabled={restoring}
        onClick={() => {
          setAttempt({ target: undo, failed: false });
          void undo
            .restore()
            .catch(() =>
              setAttempt((previous) =>
                previous?.target === undo ? { target: undo, failed: true } : previous,
              ),
            );
        }}
      >
        {words.t("undo")}
      </button>
    </div>
  );
}
