import { CHAT_SEARCH_LIMIT } from "@rakazo/contracts";
import { useEffect, useState } from "react";
import { useSearch } from "../search/use-search";

/** Finds text in one chat and jumps to its newest match; steps go from there to older ones. */
export function useThreadFind(
  chat: { botId?: string; groupId?: string },
  jump: (messageId: string) => void,
) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const { hits, loading, error, retry } = useSearch(query, { kind: "message", ...chat });

  const show = (next: number) => {
    setIndex(next);
    const messageId = hits[next]?.messageId;
    if (messageId) jump(messageId);
  };
  useEffect(() => show(0), [hits]);

  const total = hits.length === CHAT_SEARCH_LIMIT ? `${hits.length}+` : hits.length;
  return {
    query,
    setQuery,
    /** The place among the matches, empty without any; null until a search has finished. */
    position:
      query.trim() && !loading && !error ? (hits.length ? `${index + 1}/${total}` : "") : null,
    step: (by: 1 | -1) => {
      if (hits.length) show((index + by + hits.length) % hits.length);
    },
    error,
    retry: { onPress: retry, busy: loading },
  };
}
