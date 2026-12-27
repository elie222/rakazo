import { t } from "@lingui/core/macro";
import { SEARCH_HITS_MAX } from "@rakazo/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "../api/user-error";
import { useSearch } from "../search/use-search";

/**
 * Whether Find is open. Its bar covers the message box, so it gives the box back when a reply or
 * an attachment lands there, and it closes when the chat changes or is emptied.
 */
export function useFindOpen({
  threadKey,
  threadId,
  emptied,
  replyId,
  quotes,
  attachments,
}: {
  threadKey?: string;
  /** The bot's chat on screen, once known. */
  threadId?: string;
  emptied: boolean;
  replyId?: string;
  quotes: number;
  attachments: number;
}) {
  const [isOpen, setOpen] = useState(false);
  const open = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);
  useEffect(close, [threadKey, replyId, quotes, attachments]);
  // The id may arrive after the chat is open; only a second one is another chat with the bot.
  const knownThreadId = useRef(threadId);
  useEffect(() => {
    if (knownThreadId.current) close();
    knownThreadId.current = threadId;
  }, [threadId]);
  useEffect(() => {
    if (emptied) close();
  }, [emptied]);
  return { isOpen, open, close };
}

/**
 * Finds text in one chat and jumps to its newest match; steps go from there to older ones.
 * `stopJump` runs when Find closes or its word changes, for a jump that is still loading.
 */
export function useThreadFind(
  chat: { botId?: string; groupId?: string },
  jump: (messageId: string) => Promise<void>,
  stopJump?: () => void,
) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [jumpError, setJumpError] = useState<string | null>(null);
  const { hits, loading, error, retry } = useSearch(query, { kind: "message", ...chat });

  const show = async (next: number) => {
    setIndex(next);
    setJumpError(null);
    const messageId = hits[next]?.messageId;
    try {
      if (messageId) await jump(messageId);
    } catch (reason) {
      setJumpError(errorText(reason, t`Could not open message`));
    }
  };
  useEffect(() => {
    void show(0);
    return () => stopJump?.();
  }, [hits]);

  const total = hits.length === SEARCH_HITS_MAX ? `${hits.length}+` : hits.length;
  const place = hits.length ? `${index + 1}/${total}` : "";
  return {
    query,
    setQuery,
    /** The place among the matches, empty without any; null until a search has finished. */
    position: query.trim() && !loading && !error ? place : null,
    step: (by: 1 | -1) => {
      if (hits.length) void show((index + by + hits.length) % hits.length);
    },
    error,
    retry: { onPress: retry, busy: loading },
    jumpError,
  };
}
