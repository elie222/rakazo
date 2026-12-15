import type { ComputerStatus, ThreadSnapshot } from "@rakazo/contracts";
import { reconcileRefreshedThread } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback, useEffect, useRef } from "react";
import type { ChatTarget, SpaceQueries } from "../query/query";
import { queryClient, spaceQueries } from "../query/query";
import type { RpcClient } from "../query/rpc";
import { rpcForSpace } from "../query/rpc";
import { sharedInflight } from "../query/shared-inflight";

/** How many uncached chats from the top of the sidebar warm in the background for instant switching. */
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

/**
 * Attach to an in-flight prefetch for this chat on initial open instead of starting a duplicate
 * threads.get, while still respecting the caller's AbortSignal.
 */
export function takeInflightThread(
  queryKey: readonly unknown[],
  signal?: AbortSignal,
): Promise<ThreadSnapshot> | undefined {
  const pending = inflightThreads.get(inflightKey(queryKey));
  if (!pending) return undefined;
  if (!signal) return pending;
  if (signal.aborted)
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<ThreadSnapshot>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (snap) => {
        signal.removeEventListener("abort", onAbort);
        resolve(snap);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

// A live event can change one field while the server independently updates another.
// Include keys removed locally so a dismissed warning or released lease stays cleared.
function mergeComputerUpdates(
  initial: ComputerStatus,
  current: ComputerStatus,
  fetched: ComputerStatus,
) {
  if (initial.computerId !== current.computerId || current.computerId !== fetched.computerId)
    return fetched;
  const merged = { ...fetched };
  const keys = Object.keys({ ...initial, ...current }) as (keyof ComputerStatus)[];
  for (const key of keys) {
    if (current[key] !== initial[key]) Object.assign(merged, { [key]: current[key] });
  }
  return merged;
}

/** Prefetch a chat's snapshot into the query cache; concurrent callers share one request. */
export function prefetchThread(
  queries: SpaceQueries,
  rpc: RpcClient,
  target: ChatTarget,
  signal?: AbortSignal,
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
      const initial = queryClient.getQueryData<ThreadSnapshot>(queryKey);
      const snap = await rpc.threads.get(target, signal ? { signal } : undefined);
      const latest = queryClient.setQueryData<ThreadSnapshot>(queryKey, (existing) => {
        if (!existing || existing.threadId !== snap.threadId) return snap;
        // Computer updates (e.g. dismissing a disk warning) don't advance the transcript cursor.
        // Apply them before reconciliation so a live takeover can still clear the busy flag.
        const current = existing.computer;
        let refreshed = snap;
        const baseline = initial?.threadId === snap.threadId ? initial?.computer : undefined;
        if (current && baseline && snap.computer && current !== baseline) {
          refreshed = { ...snap, computer: mergeComputerUpdates(baseline, current, snap.computer) };
        } else if (current && existing.cursor > snap.cursor && (!baseline || !snap.computer)) {
          refreshed = { ...snap, computer: current };
        }
        // Progress can arrive before the request that carries the corresponding run record.
        const { snapshot, computer } = reconcileRefreshedThread(
          existing,
          refreshed,
          current ?? null,
        );
        return (snapshot.computer ?? null) === computer
          ? snapshot
          : { ...snapshot, computer: computer ?? undefined };
      });
      cachedAt.set(key, Date.now());
      // A chat opened during the fetch shares this result and writes it back to the cache.
      return latest ?? snap;
    }),
  );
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

/** Prefetches sidebar chats on intent and warms the top uncached chats once the active chat paints. */
export function useChatPreload({
  ready,
  userId,
  spaceId,
  queries,
  rpc,
  targets,
}: {
  ready: boolean;
  userId: string | undefined;
  spaceId: string | null;
  queries: SpaceQueries;
  rpc: RpcClient;
  targets: readonly ChatTarget[];
}) {
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const preloadedSpaceRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ready || !spaceId || preloadedSpaceRef.current === spaceId) return;
    const abort = new AbortController();
    void preloadTopChats({ queries, rpc, targets: targetsRef.current, signal: abort.signal }).then(
      (completed) => {
        if (completed) preloadedSpaceRef.current = spaceId;
      },
    );
    return () => abort.abort();
  }, [ready, spaceId, queries, rpc]);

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
