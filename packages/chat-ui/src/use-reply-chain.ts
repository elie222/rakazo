import type { LiveThreadMessage } from "@rakazo/core";
import { isLiveMessage, projectMessageReactions } from "@rakazo/core";
import { useEffect, useMemo, useRef } from "react";

type ReplyPage<M> = { messages: M[]; runIds: string[]; nextCursor: number | null };

export function replyChainView<M extends LiveThreadMessage>(
  messageId: string,
  snapshot: readonly M[],
  pages?: readonly ReplyPage<M>[],
) {
  const rows = new Map<string, M>();
  const runs = new Set<string>();
  for (const page of pages?.slice().reverse() ?? []) {
    for (const row of page.messages) rows.set(row.id, row);
    for (const id of page.runIds) runs.add(id);
  }
  // Messages arrive in order. A new reply can start streaming before the history read returns.
  for (const row of snapshot) {
    const linked = row.replyToMessageId
      ? rows.has(row.replyToMessageId)
      : row.role === "bot" && row.runId && runs.has(row.runId);
    if (!rows.has(row.id) && !(row.id === messageId && !pages) && !linked) continue;
    rows.set(row.id, row);
    if (row.role === "user" && row.runId) runs.add(row.runId);
  }
  const messages = [...rows.values()];
  const target = projectMessageReactions(messages).visibleMessages.findLast(
    (m) => !isLiveMessage(m),
  );
  return { messages, replyId: target?.id ?? messageId };
}

export function useReplyChain<M extends LiveThreadMessage>(
  messageId: string | undefined,
  messages: M[] | undefined,
  query: {
    data?: { pages: ReplyPage<M>[] };
    refetch: () => Promise<unknown>;
    fetchNextPage: () => Promise<unknown>;
    isFetchingNextPage: boolean;
  },
) {
  const previous = useRef(messages);
  const { data, refetch } = query;
  useEffect(() => {
    const before = previous.current;
    previous.current = messages;
    if (!messageId || !messages || before === messages) return;
    // In-place card edits keep their sequence number. Streaming ticks only replace live rows.
    const saved = messages.filter((m) => !isLiveMessage(m));
    const prior = before?.filter((m) => !isLiveMessage(m));
    if (saved.length !== prior?.length || saved.some((row, i) => row !== prior[i])) void refetch();
  }, [messages, messageId, refetch]);
  const view = useMemo(
    () => (messageId ? replyChainView(messageId, messages ?? [], data?.pages) : null),
    [messageId, messages, data],
  );
  if (!view) return null;
  return {
    ...view,
    olderCursor: data?.pages.at(-1)?.nextCursor ?? null,
    loadingOlder: query.isFetchingNextPage,
    onLoadOlder: async () => {
      await query.fetchNextPage();
    },
  };
}
