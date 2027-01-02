import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { SearchHit } from "@rakazo/contracts";
import { normalizeSpaceSearchQuery } from "@rakazo/core";
import { useEffect, useRef, useState } from "react";
import { errorText } from "../api/user-error";
import type { SearchQueryFilter } from "./search";
import { querySpaceSearch } from "./search";

export function useSearch(query: string, filter?: SearchQueryFilter) {
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const kind = filter?.kind;
  const botId = filter?.botId;
  const groupId = filter?.groupId;
  const requestKey = normalizeSpaceSearchQuery(query);
  const scopeKey = `${requestKey}\n${kind ?? ""}\n${botId ?? ""}\n${groupId ?? ""}\n${attempt}`;
  // Each query and retry gets its own signal, aborted once a newer one replaces it.
  const searchAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    setHits([]);
    setError(null);
    setLoading(Boolean(requestKey));
    if (!requestKey) return;
    const abort = new AbortController();
    searchAbort.current = abort;
    return () => abort.abort();
  }, [requestKey, scopeKey]);
  useTimeout(
    () => {
      const abort = searchAbort.current;
      if (!abort) return;
      // Pass raw input: trimming the capped key could drop a space at the cut.
      const activeFilter = kind || botId || groupId ? { kind, botId, groupId } : undefined;
      void (
        activeFilter
          ? querySpaceSearch(query, abort.signal, activeFilter)
          : querySpaceSearch(query, abort.signal)
      )
        .then((hits) => {
          if (!abort.signal.aborted) setHits(hits);
        })
        .catch((reason: unknown) => {
          if (!abort.signal.aborted) setError(errorText(reason));
        })
        .finally(() => {
          if (!abort.signal.aborted) setLoading(false);
        });
    },
    requestKey ? 200 : null,
    scopeKey,
  );
  return { hits, loading, error, retry: () => setAttempt((value) => value + 1) };
}
