import type { NotificationResumeReason } from "@rakazo/contracts";
import type {
  DataTag,
  InfiniteData,
  QueryClient,
  QueryFunction,
  QueryKey,
} from "@tanstack/query-core";
import { hashKey, isCancelledError } from "@tanstack/query-core";

type NotificationResumeState = {
  cursor: string;
  attempt: number;
  reason?: NotificationResumeReason;
};

/**
 * A checkpoint covers delivered signals, not the reads they started. Request the opening
 * signals again if an open screen still needs recovery, including manually loaded queries.
 */
export function notificationResumeState(
  client: QueryClient,
  cursor: string,
  attempt = 0,
): NotificationResumeState {
  if (!cursor) {
    return { cursor: "", attempt, reason: attempt > 0 ? "no_checkpoint" : "initial" };
  }
  let hasError = false;
  let hasFetching = false;
  for (const query of client.getQueryCache().getAll()) {
    if (query.getObserversCount() <= 0) continue;
    if (query.state.status === "error") hasError = true;
    if (query.state.fetchStatus !== "idle") hasFetching = true;
    if (hasError && hasFetching) break;
  }
  if (hasError && hasFetching) {
    return { cursor: "", attempt, reason: "query_error_and_fetching" };
  }
  if (hasError) return { cursor: "", attempt, reason: "query_error" };
  if (hasFetching) return { cursor: "", attempt, reason: "query_fetching" };
  return { cursor, attempt };
}

export function notificationResumeCursor(client: QueryClient, cursor: string): string {
  return notificationResumeState(client, cursor).cursor;
}

/**
 * Writes what a save confirmed. An older read still in flight is cancelled first, or it could
 * land afterwards and put the value from before the save back on screen. Return undefined from
 * the updater to leave the cache alone.
 */
export async function writeSaved<T, E>(
  client: QueryClient,
  queryKey: DataTag<QueryKey, T, E>,
  update: (current: T | undefined) => T | undefined,
): Promise<void> {
  await client.cancelQueries({ queryKey, exact: true });
  client.setQueryData(queryKey, update);
}

/**
 * Forgets all but the first page of a paged read once its list is left, so coming back paints and
 * reads only the newest page.
 */
export async function keepFirstPage(client: QueryClient, queryHash: string): Promise<void> {
  const query = client.getQueryCache().get<InfiniteData<unknown>>(queryHash);
  if (!query?.state.data || query.state.data.pages.length < 2) return;
  const { queryKey } = query;
  await writeSaved<InfiniteData<unknown>, unknown>(
    client,
    queryKey as DataTag<QueryKey, InfiniteData<unknown>, unknown>,
    (data) => data && { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) },
  );
  // Writing marks the read fresh, which would skip the read on coming back.
  await client.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
}

export type SaveCacheWriter = <
  TQueryFnData = unknown,
  TTaggedQueryKey extends QueryKey = QueryKey,
  TInferredQueryFnData = TTaggedQueryKey extends DataTag<unknown, infer TData, unknown>
    ? TData
    : TQueryFnData,
>(
  queryKey: TTaggedQueryKey,
  update: (current: TInferredQueryFnData | undefined) => TInferredQueryFnData | undefined,
) => Promise<void>;

/**
 * Runs a save's cache updates against `client`, canceling any older in-flight read of each key
 * before writing and waiting for every update even if the callback did not await them.
 */
export async function applySaveWrites<Input, Saved>(
  client: QueryClient,
  write: (saved: Saved, input: Input, set: SaveCacheWriter) => unknown,
  saved: Saved,
  input: Input,
): Promise<void> {
  const pending: Promise<void>[] = [];
  const set: SaveCacheWriter = (queryKey, update) => {
    const done = client.cancelQueries({ queryKey, exact: true }).then(() => {
      client.setQueryData(queryKey, update as never);
    });
    pending.push(done);
    return done;
  };
  await write(saved, input, set);
  await Promise.all(pending);
}

const freshAnswersByClient = new WeakMap<QueryClient, Map<string, Promise<unknown>>>();

/**
 * Reads data again. After a change, a read already in flight started before it, so that read is
 * cancelled rather than reused and the answer comes from a request sent afterwards. `reuse` is
 * for a screen opening, where sharing an in-flight read is fine.
 */
export async function fetchFresh<T, E>(
  client: QueryClient,
  options: { queryKey: DataTag<QueryKey, T, E>; queryFn: QueryFunction<T> },
  { reuse = false } = {},
): Promise<T> {
  if (reuse) return client.fetchQuery({ ...options, staleTime: 0 });
  const freshAnswers = freshAnswersByClient.get(client) ?? new Map<string, Promise<unknown>>();
  freshAnswersByClient.set(client, freshAnswers);
  // Claimed before cancelling, so a refresh this one cancels can wait for its final answer.
  const key = hashKey(options.queryKey);
  let settle!: (answer: Promise<T>) => void;
  const answer = new Promise<T>((resolve) => {
    settle = resolve;
  });
  answer.catch(() => undefined);
  freshAnswers.set(key, answer);
  const run = (async () => {
    try {
      await client.cancelQueries({ queryKey: options.queryKey, exact: true });
      return await client.fetchQuery({ ...options, staleTime: 0 });
    } catch (error) {
      const newer = freshAnswers.get(key);
      // A newer refresh of the same data cancelled this one; its answer is newer still.
      if (isCancelledError(error) && newer && newer !== answer) return newer as Promise<T>;
      throw error;
    }
  })();
  settle(run);
  try {
    return await run;
  } finally {
    if (freshAnswers.get(key) === answer) freshAnswers.delete(key);
  }
}
