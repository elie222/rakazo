import { AsyncLocalStorage } from "node:async_hooks";

type CacheBucket = Map<string, Promise<unknown>>;
type ReadCacheStore = Map<object, CacheBucket>;

/** Immutable snapshot of a `withReadCache` scope, safe to seed an immediate local handoff. */
export type ReadCacheSnapshot = ReadonlyMap<object, ReadonlyMap<string, Promise<unknown>>>;

const readCacheStorage = new AsyncLocalStorage<ReadCacheStore | undefined>();
const pendingSeedStorage = new AsyncLocalStorage<{ seed?: ReadCacheSnapshot } | undefined>();

function cloneStore(source: ReadCacheSnapshot): ReadCacheStore {
  const copy: ReadCacheStore = new Map();
  for (const [db, bucket] of source) {
    if (bucket.size > 0) copy.set(db, new Map(bucket));
  }
  return copy;
}

/**
 * Runs a read-heavy phase (such as run assembly) with an in-memory promise cache keyed by
 * database client reference and lookup key. The cache lives only for the callback and never
 * crosses requests, runs, or transaction clients (`tx` is a distinct object reference).
 * When a one-shot handoff seed was attached via `withReadCacheSeed`, it is consumed here so
 * reads after this phase return to hitting Postgres directly.
 */
export function withReadCache<T>(fn: () => Promise<T>, seed?: ReadCacheSnapshot): Promise<T> {
  if (seed) return readCacheStorage.run(cloneStore(seed), fn);
  if (readCacheStorage.getStore()) return fn();
  const pending = pendingSeedStorage.getStore();
  if (pending?.seed) {
    const handedOff = pending.seed;
    pending.seed = undefined;
    return readCacheStorage.run(cloneStore(handedOff), fn);
  }
  return readCacheStorage.run(new Map(), fn);
}

/**
 * Attaches a one-shot read-cache seed for the next `withReadCache` scope inside `fn` (such as
 * run assembly) without keeping the cache active outside that scope. Passing `undefined` clears
 * any enclosing read-cache scope or pending seed.
 */
export function withReadCacheSeed<T>(
  seed: ReadCacheSnapshot | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return readCacheStorage.run(undefined, () =>
    pendingSeedStorage.run(seed ? { seed } : undefined, fn),
  );
}

/** Captures a shallow snapshot of the current `withReadCache` scope, if non-empty. */
export function snapshotReadCache(): ReadCacheSnapshot | undefined {
  const store = readCacheStorage.getStore();
  if (!store || store.size === 0) return undefined;
  const copy = cloneStore(store);
  return copy.size > 0 ? copy : undefined;
}

/** Removes one memoized entry from the active `withReadCache` scope after a write changes it. */
export function evictReadCache(db: object, key: string): void {
  readCacheStorage.getStore()?.get(db)?.delete(key);
}

/** Whether execution is currently inside a `withReadCache` scope. */
export function hasReadCache(): boolean {
  return readCacheStorage.getStore() !== undefined;
}

/**
 * Memoizes a read-only database lookup within the active `withReadCache` scope.
 * Outside a scope, runs `load` directly. Rejected promises are evicted immediately.
 */
export function cachedRead<T>(db: object, key: string, load: () => Promise<T>): Promise<T> {
  const store = readCacheStorage.getStore();
  if (!store) return load();
  let bucket = store.get(db);
  if (!bucket) {
    bucket = new Map();
    store.set(db, bucket);
  }
  const hit = bucket.get(key);
  if (hit) return hit as Promise<T>;
  const promise = load().catch((error: unknown) => {
    bucket.delete(key);
    throw error;
  });
  bucket.set(key, promise);
  return promise;
}
