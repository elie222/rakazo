import type { Bot, Group, ThreadSnapshot } from "@rakazo/contracts";
import { chatSnoozed } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback, useEffect, useRef } from "react";
import type { ChatTarget, SpaceQueries } from "../query/query";
import { queryClient, spaceQueries } from "../query/query";
import type { RpcClient } from "../query/rpc";
import { rpcForSpace } from "../query/rpc";
import { sharedInflight } from "../query/shared-inflight";

/** How many chats from the top of the sidebar warm in the background for instant switching. */
export const PRELOADED_CHATS = 4;

/** Skip re-prefetching a chat whose snapshot was cached or prefetched moments ago. */
const PREFETCH_FRESH_MS = 15_000;

const inflightThreads = new Map<string, Promise<ThreadSnapshot>>();
const cachedAt = new Map<string, number>();

function inflightKey(queryKey: readonly unknown[]): string {
  return JSON.stringify(queryKey);
}

/** Remember that a chat's snapshot was just cached so hover prefetching won't re-fetch it right away. */
export function noteThreadCached(queryKey: readonly unknown[]): void {
  cachedAt.set(inflightKey(queryKey), Date.now());
}

/** Attach to an in-flight prefetch for this chat instead of starting a duplicate threads.get. */
export function takeInflightThread(
  queryKey: readonly unknown[],
): Promise<ThreadSnapshot> | undefined {
  return inflightThreads.get(inflightKey(queryKey));
}

/** Prefetch a chat's snapshot into the query cache; concurrent callers share one request. */
export function prefetchThread(
  queries: SpaceQueries,
  rpc: RpcClient,
  target: ChatTarget,
): Promise<ThreadSnapshot | undefined> {
  const queryKey = queries.threads.get.queryKey({ input: target });
  const key = inflightKey(queryKey);
  if (
    queryClient.getQueryData(queryKey) !== undefined &&
    Date.now() - (cachedAt.get(key) ?? 0) < PREFETCH_FRESH_MS
  ) {
    return Promise.resolve(undefined);
  }
  return bestEffort(
    "prefetch thread snapshot",
    sharedInflight(inflightThreads, key, async () => {
      const snap = await rpc.threads.get(target);
      queryClient.setQueryData(queryKey, snap);
      cachedAt.set(key, Date.now());
      return snap;
    }),
  );
}

/**
 * Warms the first few uncached chats in the sidebar one at a time so switching into them
 * paints at once instead of waiting on a cold threads.get.
 */
export async function preloadTopChats({
  queries,
  rpc,
  bots,
  groups,
  activeBotId,
  activeGroupId,
  signal,
}: {
  queries: SpaceQueries;
  rpc: RpcClient;
  bots: readonly Pick<Bot, "id" | "pinned" | "snoozedUntil">[];
  groups: readonly Pick<Group, "id" | "pinned" | "snoozedUntil">[];
  activeBotId?: string;
  activeGroupId?: string;
  signal: AbortSignal;
}): Promise<void> {
  const now = Date.now();
  const candidates: Array<{ target: ChatTarget; pinned: boolean }> = [
    ...bots
      .filter((bot) => bot.id !== activeBotId && !chatSnoozed(bot, now))
      .map((bot) => ({ target: { botId: bot.id } as ChatTarget, pinned: bot.pinned })),
    ...groups
      .filter((group) => group.id !== activeGroupId && !chatSnoozed(group, now))
      .map((group) => ({ target: { groupId: group.id } as ChatTarget, pinned: group.pinned })),
  ];
  candidates.sort((a, b) => Number(b.pinned) - Number(a.pinned));
  for (const { target } of candidates.slice(0, PRELOADED_CHATS)) {
    if (signal.aborted) return;
    const queryKey = queries.threads.get.queryKey({ input: target });
    if (queryClient.getQueryData(queryKey) !== undefined) continue;
    await prefetchThread(queries, rpc, target);
  }
}

/** Prefetches sidebar chats on intent and warms the top chats once the active chat has painted. */
export function useChatPreload({
  ready,
  userId,
  spaceId,
  queries,
  rpc,
  bots,
  groups,
  activeBotId,
  activeGroupId,
}: {
  ready: boolean;
  userId: string | undefined;
  spaceId: string | null;
  queries: SpaceQueries;
  rpc: RpcClient;
  bots: readonly Pick<Bot, "id" | "pinned" | "snoozedUntil">[];
  groups: readonly Pick<Group, "id" | "pinned" | "snoozedUntil">[];
  activeBotId?: string;
  activeGroupId?: string;
}) {
  const preloadedSpaceRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ready || !spaceId || preloadedSpaceRef.current === spaceId) return;
    preloadedSpaceRef.current = spaceId;
    const abort = new AbortController();
    void preloadTopChats({
      queries,
      rpc,
      bots,
      groups,
      activeBotId,
      activeGroupId,
      signal: abort.signal,
    });
    return () => abort.abort();
  }, [ready, spaceId, queries, rpc, bots, groups, activeBotId, activeGroupId]);

  return useCallback(
    (chatSpaceId: string, target: ChatTarget) => {
      const targetQueries =
        chatSpaceId === spaceId ? queries : spaceQueries(userId ?? null, chatSpaceId);
      const targetRpc = chatSpaceId === spaceId ? rpc : rpcForSpace(chatSpaceId);
      void prefetchThread(targetQueries, targetRpc, target);
    },
    [queries, rpc, spaceId, userId],
  );
}
