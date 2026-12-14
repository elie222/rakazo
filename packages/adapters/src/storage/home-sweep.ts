import type { AgentHomeStore } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { LocalAgentHomeStore } from "./home.js";
import type { HomeCacheOptions } from "./home-cache-lock.js";
import { unwrapObjectAgentHomeStore } from "./home-object-store.js";
import { RemoteDiskAgentHomeStore } from "./home-remote-disk.js";

const SWEEP_INTERVAL_MS = 60 * 60_000;
/** Leftover staging and idle cached copies are cleared this often. */
export const HOME_CACHE_SWEEP_INTERVAL_MS = 10 * 60_000;

/** Each host has its own downloads. Only the worker sweeps shared storage. */
export async function sweepHomeCache(
  home: LocalAgentHomeStore,
  now = Date.now(),
  options: HomeCacheOptions = {},
) {
  const { signal } = options;
  if (signal?.aborted) return;
  const staging = await home.removeStaleStaging(now, signal);
  if (signal?.aborted) return;
  const cached = (await unwrapObjectAgentHomeStore(home)?.evictIdleCaches(now, options)) ?? 0;
  if (staging || cached)
    getLogger().info("home.cache.swept", {
      "home.staging.removed": staging,
      "home.cache.evicted": cached,
    });
}

/**
 * Home cleanup for the worker's reconciler: staging left by killed processes and idle cached
 * copies every ten minutes, and unowned objects or remote disks hourly.
 */
export function homeStorageSweeper(
  home: AgentHomeStore,
  options: HomeCacheOptions,
): (() => Promise<void>) | undefined {
  if (!(home instanceof LocalAgentHomeStore)) return undefined;
  const objectStore = unwrapObjectAgentHomeStore(home);
  let lastCache: number | undefined;
  let lastDisks: number | undefined;
  let lastObjects: number | undefined;
  return async () => {
    const now = Date.now();
    if (lastCache === undefined || now - lastCache >= HOME_CACHE_SWEEP_INTERVAL_MS) {
      lastCache = now;
      await sweepHomeCache(home, now, options);
    }
    if (options.signal?.aborted) return;
    let firstError: unknown;
    if (
      home instanceof RemoteDiskAgentHomeStore &&
      (lastDisks === undefined || now - lastDisks >= SWEEP_INTERVAL_MS)
    ) {
      try {
        const removedDisks = await home.sweep(now);
        lastDisks = now;
        if (removedDisks)
          getLogger().info("home.storage.swept", { "home.disks.removed": removedDisks });
      } catch (error) {
        firstError = error;
      }
    }
    if (
      !options.signal?.aborted &&
      objectStore &&
      (lastObjects === undefined || now - lastObjects >= SWEEP_INTERVAL_MS)
    ) {
      try {
        const removedObjects = await objectStore.sweep(now);
        lastObjects = now;
        if (removedObjects)
          getLogger().info("home.storage.swept", { "home.objects.removed": removedObjects });
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  };
}
