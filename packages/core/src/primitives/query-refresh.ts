/** A change signal makes any read already in flight older than the change. */
export async function refreshQueriesAfterSignal<Filters extends object>(
  client: {
    cancelQueries(filters: Filters & { type: "active" }): Promise<void>;
    invalidateQueries(filters: Filters): Promise<void>;
  },
  filters: Filters,
): Promise<void> {
  // Invalidation alone reuses an initial fetch while it has no cached data yet.
  // Unobserved fetches have callers awaiting their result rather than a refreshed observer.
  await client.cancelQueries({ ...filters, type: "active" });
  await client.invalidateQueries(filters);
}

/**
 * Like `refreshQueriesAfterSignal`, but a read in flight finishes instead of being aborted, and
 * the queries read again after it.
 */
export async function refreshQueriesAfterInFlight<Filters extends object>(
  client: {
    getQueryCache(): {
      findAll(filters: Filters & { fetchStatus: "fetching" }): Array<{
        promise?: Promise<unknown>;
      }>;
    };
    invalidateQueries(filters: Filters, options: { cancelRefetch: false }): Promise<void>;
  },
  filters: Filters,
): Promise<void> {
  const inFlight = client.getQueryCache().findAll({ ...filters, fetchStatus: "fetching" });
  await Promise.all(inFlight.map((query) => query.promise?.catch(() => undefined)));
  await client.invalidateQueries(filters, { cancelRefetch: false });
}
