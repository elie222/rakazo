import { t } from "@lingui/core/macro";
import { SEARCH_HITS_MAX } from "@rakazo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "../api/user-error";
import { useSearch } from "../search/use-search";

/**
 * Tracks whether Find in chat is open. Closes when the user switches chats, the bot's thread
 * changes (e.g. shared <-> private), or Find becomes unavailable.
 */
export function useThreadFindOpen(
  threadKey: string | undefined,
  threadId: string | undefined,
  unavailable: boolean,
) {
  const [isOpen, setIsOpen] = useState(false);
  const open = useCallback(() => setIsOpen(true), []);
  const close = useCallback(() => setIsOpen(false), []);

  useEffect(() => {
    close();
  }, [threadKey, close]);

  // The first threadId may arrive after the chat opens; only a subsequent change is another chat.
  const knownThreadId = useRef(threadId);
  useEffect(() => {
    if (knownThreadId.current && knownThreadId.current !== threadId) close();
    knownThreadId.current = threadId;
  }, [threadId, close]);

  useEffect(() => {
    if (unavailable) close();
  }, [unavailable, close]);

  return { isOpen, open, close };
}

/**
 * Finds matching messages in one chat and jumps to the newest match first; stepping moves
 * toward older (by: 1) or newer (by: -1) matches.
 */
export function useThreadFind(
  chat: { botId?: string; groupId?: string },
  jump: (messageId: string) => Promise<void>,
) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [jumpError, setJumpError] = useState<string | null>(null);
  const { hits, loading, error, retry } = useSearch(query, { kind: "message", ...chat });
  const latestJump = useRef(jump);
  latestJump.current = jump;

  const show = useCallback(
    async (next: number) => {
      setIndex(next);
      setJumpError(null);
      const messageId = hits[next]?.messageId;
      if (!messageId) return;
      try {
        await latestJump.current(messageId);
      } catch (reason) {
        setJumpError(errorText(reason, t`Could not open message`));
      }
    },
    [hits],
  );

  useEffect(() => {
    void show(0);
  }, [show]);

  const total = hits.length === SEARCH_HITS_MAX ? `${hits.length}+` : hits.length;
  const place = hits.length ? `${index + 1}/${total}` : "";
  return {
    query,
    setQuery,
    /** Position among matches (empty if none), or null while idle/loading/errored. */
    position: query.trim() && !loading && !error ? place : null,
    step: (by: 1 | -1) => {
      if (hits.length) void show((index + by + hits.length) % hits.length);
    },
    error,
    retry: { onPress: retry, busy: loading },
    jumpError,
  };
}
