import { useLingui } from "@lingui/react/macro";
import { MAX_REPLY_QUOTES } from "@rakazo/contracts";
import type { PageCitation } from "@rakazo/core";
import { citationKey, pageCitationText } from "@rakazo/core";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import {
  readDraftCitations,
  subscribeDraftCitations,
  writeDraftCitations,
} from "../../../lib/composer/composer-draft";
import type { PageSession } from "../../../lib/pages/pages";

export function usePageCitations(
  draftKey: string,
  session: PageSession | null,
  markEdited: () => void,
) {
  const { t } = useLingui();
  const quotes =
    useSyncExternalStore(
      (notify) => subscribeDraftCitations(draftKey, notify),
      () => readDraftCitations(draftKey),
    ) ?? [];
  // The draft store can render a new chip before a separate state update reaches it.
  const [restored] = useState(quotes);
  const [full, setFull] = useState(false);
  function change(next: PageCitation[]) {
    markEdited();
    setFull(false);
    writeDraftCitations(draftKey, next);
  }
  const add = useEffectEvent((citation: PageCitation) => {
    const current = readDraftCitations(draftKey) ?? [];
    if (current.some((q) => citationKey(q) === citationKey(citation))) return;
    if (current.length >= MAX_REPLY_QUOTES) {
      setFull(true);
      return;
    }
    change([...current, citation]);
  });
  useEffect(() => session?.subscribeCitations((citation) => add(citation)), [session]);
  return {
    items: quotes.map((q) => ({
      key: citationKey(q),
      autoOpen: !restored.includes(q),
      author: q.anchor.section,
      text: q.text,
      comment: q.comment,
    })),
    limit: full ? t`A reply can quote up to ${MAX_REPLY_QUOTES} passages.` : null,
    comment: (index: number, comment: string) =>
      change(quotes.map((q, i) => (i === index ? { ...q, comment } : q))),
    remove: (index: number) => change(quotes.filter((_, i) => i !== index)),
    clear: () => change([]),
    appendTo: (text: string, pageId?: string) =>
      quotes.length ? [text, pageCitationText(quotes, pageId)].filter(Boolean).join("\n\n") : text,
    accepted() {
      if (!quotes.length) return;
      setFull(false);
      const current = readDraftCitations(draftKey);
      if (current)
        writeDraftCitations(
          draftKey,
          current.filter((q) => !quotes.includes(q)),
        );
    },
  };
}
