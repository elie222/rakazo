import type { ThreadSnapshot } from "@rakazo/contracts";
import { reconcileRefreshedThread, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback, useEffect, useRef } from "react";
import { localCache } from "../cache/local-cache";
import type { ChatTarget, SpaceQueries } from "../query/query";
import { queryClient, scopeIdsFromQueryKey, spaceQueries } from "../query/query";
import type { RpcClient } from "../query/rpc";
import { rpcForSpace } from "../query/rpc";
import { sharedInflight } from "../query/shared-inflight";

/** How many uncached chats from the top of the sidebar warm in the background for instant switching. */
export const PRELOADED_CHATS = 12;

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

/**
 * Attach to an in-flight prefetch for this chat on initial open instead of starting a duplicate
 * threads.get, while still respecting the caller's AbortSignal.
 */
export function takeInflightThread(
  queryKey: readonly unknown[],
  signal?: AbortSignal,
): Promise<ThreadSnapshot> | undefined {
  const pending = inflightThreads.get(inflightKey(queryKey));
  return pending && withAbort(pending, signal);
}

/** A cleared chat never reopens showing its old messages, even when it was not open. */
export function forgetClearedThread(
  userId: string | null,
  spaceId: string,
  target: ChatTarget,
): Promise<void> {
  // A shell opened without a chosen Space files its chats under none.
  for (const scopeId of [spaceId, null]) {
    const queryKey = spaceQueries(userId, scopeId).threads.get.queryKey({ input: target });
    inflightThreads.delete(inflightKey(queryKey));
    cachedAt.delete(inflightKey(queryKey));
    queryClient.removeQueries({ queryKey, exact: true });
  }
  return localCache.forgetThreads(
    queryClient,
    userId,
    (_, saved) => saved.botId === target.botId && saved.groupId === target.groupId,
  );
}

/** Prefetch a chat's snapshot into the query cache; concurrent callers share one request. */
export function prefetchThread(
  queries: SpaceQueries,
  rpc: RpcClient,
  target: ChatTarget,
  signal?: AbortSignal,
  options?: { force?: boolean },
): Promise<ThreadSnapshot | undefined> {
  const queryKey = queries.threads.get.queryKey({ input: target });
  const key = inflightKey(queryKey);
  if (
    !options?.force &&
    queryClient.getQueryData(queryKey) !== undefined &&
    Date.now() - (cachedAt.get(key) ?? 0) < PREFETCH_FRESH_MS
  ) {
    return Promise.resolve(undefined);
  }
  // Sidebar cleanup cancels its wait. An open chat may still need the shared read.
  const pending: Promise<ThreadSnapshot> = sharedInflight(inflightThreads, key, async () => {
    const initial = queryClient.getQueryData<ThreadSnapshot>(queryKey);
    const snap = await rpc.threads.get(target);
    // Cold prefetches need no merge. Read the latest cache again after the import.
    const updates = !queryClient.getQueryData<ThreadSnapshot>(queryKey)?.computer
      ? undefined
      : await bestEffort("load computer updates", import("@rakazo/core/reconcile-prefetch"));
    // The chat was cleared meanwhile, so this may still hold its old messages.
    if (inflightThreads.get(key) !== pending) return snap;
    const latest = queryClient.setQueryData<ThreadSnapshot>(queryKey, (existing) => {
      if (!existing || existing.threadId !== snap.threadId) return snap;
      const inputs = updates?.withComputerUpdates(initial, existing, snap);
      // Progress can arrive before the request that carries the corresponding run record.
      const { snapshot, computer } = reconcileRefreshedThread(
        existing,
        inputs?.refreshed ?? snap,
        inputs?.local ?? existing.computer ?? null,
      );
      return (snapshot.computer ?? null) === computer
        ? snapshot
        : { ...snapshot, computer: computer ?? undefined };
    });
    cachedAt.set(key, Date.now());
    const result = latest ?? snap;
    const { userId, spaceId } = scopeIdsFromQueryKey(queryKey);
    void localCache.persistThread(userId, spaceId, target, result);
    // A chat opened during the fetch shares this result and writes it back to the cache.
    return result;
  });
  return bestEffort("prefetch thread snapshot", withAbort(pending, signal), signal);
}

/**
 * Warms up to PRELOADED_CHATS uncached chats in rendered sidebar order, one at a time,
 * so switching into them paints at once instead of waiting on a cold threads.get.
 */
export async function preloadTopChats({
  queries,
  rpc,
  targets,
  signal,
}: {
  queries: SpaceQueries;
  rpc: RpcClient;
  targets: readonly ChatTarget[];
  signal: AbortSignal;
}): Promise<boolean> {
  let warmed = 0;
  for (const target of targets) {
    if (signal.aborted) return false;
    const queryKey = queries.threads.get.queryKey({ input: target });
    if (queryClient.getQueryData(queryKey) !== undefined) continue;
    await prefetchThread(queries, rpc, target, signal);
    if (signal.aborted) return false;
    warmed += 1;
    if (warmed >= PRELOADED_CHATS) break;
  }
  return !signal.aborted;
}

type UnreadPreloadTarget = {
  target: ChatTarget;
  /** Optional Space id when warming an unread chat in another Space. */
  spaceId?: string;
  /** Changes when new activity arrives in this chat (e.g. updatedAt + preview), triggering a background refresh. */
  stamp: string;
};

/** Prefetches sidebar chats on intent, warms top uncached chats, and refreshes unread chats in the background. */
export function useChatPreload({
  ready,
  userId,
  spaceId,
  queries,
  rpc,
  targets,
  unreadTargets = [],
}: {
  ready: boolean;
  userId: string | undefined;
  spaceId: string | null;
  queries: SpaceQueries;
  rpc: RpcClient;
  targets: readonly ChatTarget[];
  unreadTargets?: readonly UnreadPreloadTarget[];
}) {
  const hasTargets = targets.length > 0;
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const preloadedSpaceRef = useRef<string | null>(null);
  const warmedUnreadRef = useRef(new Map<string, string>());
  useEffect(() => {
    if (!ready || !hasTargets || !spaceId || preloadedSpaceRef.current === spaceId) return;
    const abort = new AbortController();
    void preloadTopChats({ queries, rpc, targets: targetsRef.current, signal: abort.signal }).then(
      (completed) => {
        if (completed) preloadedSpaceRef.current = spaceId;
      },
    );
    return () => abort.abort();
  }, [ready, hasTargets, spaceId, queries, rpc]);

  const unreadSignature = unreadTargets
    .map(
      (entry) =>
        `${entry.spaceId ?? spaceId ?? ""}:${"groupId" in entry.target ? entry.target.groupId : entry.target.botId}:${entry.stamp}`,
    )
    .join("|");
  const unreadRef = useRef(unreadTargets);
  unreadRef.current = unreadTargets;
  useEffect(() => {
    if (!ready || !spaceId || unreadRef.current.length === 0) return;
    const abort = new AbortController();
    void (async () => {
      for (const { target, spaceId: entrySpaceId, stamp } of unreadRef.current) {
        if (abort.signal.aborted) return;
        const targetSpaceId = entrySpaceId ?? spaceId;
        const key = `${targetSpaceId}:${"groupId" in target ? `g:${target.groupId}` : `b:${target.botId}`}`;
        if (warmedUnreadRef.current.get(key) === stamp) continue;
        const targetQueries =
          targetSpaceId === spaceId ? queries : spaceQueries(userId ?? null, targetSpaceId);
        const targetRpc = targetSpaceId === spaceId ? rpc : rpcForSpace(targetSpaceId);
        const snap = await prefetchThread(targetQueries, targetRpc, target, abort.signal, {
          force: true,
        });
        if (abort.signal.aborted) return;
        if (snap) warmedUnreadRef.current.set(key, stamp);
      }
    })();
    return () => abort.abort();
  }, [ready, spaceId, userId, unreadSignature, queries, rpc]);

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
