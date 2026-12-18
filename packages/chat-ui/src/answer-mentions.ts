import type { ComposerMention, ComposerMentionRange } from "@rakazo/core";
import {
  completeComposerMention,
  composerMentionQuery,
  filterComposerMentionTargets,
} from "@rakazo/core";
import { createContext, use, useState } from "react";

export const AnswerMentionTargets = createContext<readonly ComposerMention[]>([]);

/** A card resumes the asking bot with text. Only bot names, not composer actions, belong here. */
export function useAnswerMentions() {
  const targets = use(AnswerMentionTargets);
  const [text, setText] = useState("");
  const [selection, setSelection] = useState<ComposerMentionRange | null>(null);
  const [completion, setCompletion] = useState<ComposerMentionRange>();
  const bots =
    selection && text.includes("@") ? targets.filter((target) => target.kind === "bot") : [];
  const query =
    selection && bots.length
      ? composerMentionQuery(text, selection.start, selection.end, bots)
      : null;
  const options = query ? filterComposerMentionTargets(bots, query.query) : [];

  function select(range: ComposerMentionRange | null) {
    // Release the native caret after it has moved to the end of the completed name.
    setCompletion(undefined);
    // A delayed selection event after Escape or a pick must not reopen the list.
    setSelection((previous) => (previous ? range : null));
  }
  function change(value: string, start = value.length, end = start) {
    setText(value);
    setCompletion(undefined);
    setSelection({ start, end });
  }
  function pick(bot: ComposerMention) {
    if (!query) return;
    const next = completeComposerMention(text, query, bot);
    setText(next.text);
    setCompletion({ start: next.caret, end: next.caret });
    setSelection(null);
  }
  return { text, change, select, options, pick, completion };
}
