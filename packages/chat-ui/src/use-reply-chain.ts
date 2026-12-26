import type { LiveThreadMessage } from "@rakazo/core";
import { useEffect, useMemo, useRef } from "react";

/** The regular chat subscription also signals changes to the filtered history. */
export function useReplyChain<M extends LiveThreadMessage>(
  messageId: string | undefined,
  messages: M[] | undefined,
  query: {
    data?: { pages: { messages: M[]; nextCursor?: number | null }[] };
    refetch: () => Promise<unknown>;
    fetchNextPage: () => Promise<unknown>;
    isFetchingNextPage: boolean;
  },
) {
  const latest = messages?.at(-1)?.seq;
  const previous = useRef(latest);
  const { data, refetch } = query;
  useEffect(() => {
    if (latest === previous.current) return;
    previous.current = latest;
    if (messageId) void refetch();
  }, [latest, messageId, refetch]);
  const replies = useMemo(
    () =>
      data?.pages
        .slice()
        .reverse()
        .flatMap((page) => page.messages),
    [data],
  );
  if (!messageId) return null;
  return {
    messages: replies ?? messages?.filter((m) => m.id === messageId) ?? [],
    olderCursor: data?.pages.at(-1)?.nextCursor ?? null,
    loadingOlder: query.isFetchingNextPage,
    onLoadOlder: async () => {
      await query.fetchNextPage();
    },
  };
}
