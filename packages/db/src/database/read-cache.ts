import { AsyncLocalStorage } from "node:async_hooks";

type CacheBucket = Map<string, Promise<unknown>>;

const readCacheStorage = new AsyncLocalStorage<WeakMap<object, CacheBucket>>();

/**
 * Runs a read-heavy phase (such as run assembly) with an in-memory promise cache keyed by
 * database client reference and lookup key. The cache lives only for the callback and never
 * crosses requests, runs, or transaction clients (`tx` is a distinct object reference).
 */
export function withReadCache<T>(fn: () => Promise<T>): Promise<T> {
  if (readCacheStorage.getStore()) return fn();
  return readCacheStorage.run(new WeakMap(), fn);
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
