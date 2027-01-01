import type { ThreadPromptSuggestion } from "@rakazo/contracts";
import type { KeyboardEvent } from "react";
import { useMemo, useState } from "react";

export function usePromptSuggestion({
  suggestion,
  eligible,
  fallbackPlaceholder,
  onAccept,
}: {
  suggestion: ThreadPromptSuggestion | null | undefined;
  eligible: boolean;
  fallbackPlaceholder: string | undefined;
  onAccept: (text: string) => void;
}) {
  const [consumedRunId, setConsumedRunId] = useState<string | null>(null);
  const canTabComplete = useMemo(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
    return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  }, []);
  const offered =
    canTabComplete && eligible && suggestion && suggestion.runId !== consumedRunId
      ? suggestion
      : null;

  const consume = () => {
    if (suggestion) setConsumedRunId(suggestion.runId);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!offered) return false;
    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      setConsumedRunId(offered.runId);
      onAccept(offered.text);
      return true;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setConsumedRunId(offered.runId);
      return true;
    }
    return false;
  };

  return { placeholder: offered?.text ?? fallbackPlaceholder, consume, handleKeyDown };
}
