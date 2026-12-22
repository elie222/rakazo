import { useEffect } from "react";
import { useUndo } from "./collection.js";
import { useWords } from "./labels.js";

const UNDO_MS = 8_000;

/** Drawn once by the page: a moment to bring back the record just deleted. */
export function UndoBar() {
  const words = useWords();
  const undo = useUndo();
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(undo.dismiss, UNDO_MS);
    return () => clearTimeout(timer);
  }, [undo]);
  if (!undo) return null;
  return (
    <div className="rk-undo" role="status">
      {words.t("deleted")}
      <button type="button" onClick={() => void undo.restore().catch(undo.dismiss)}>
        {words.t("undo")}
      </button>
    </div>
  );
}
