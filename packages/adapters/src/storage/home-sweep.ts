import type { AgentHomeStore } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import type { LocalAgentHomeStore } from "./home.js";
import type { HomeCacheOptions } from "./home-cache-lock.js";
import { IDLE_CACHE_MS, unwrapObjectAgentHomeStore } from "./home-object-store.js";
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
  const objectStore = unwrapObjectAgentHomeStore(home);
  // Recovery folders can outlive a switch away from object storage.
  if (!objectStore) await home.removeRejectedHomes(now - IDLE_CACHE_MS, signal);
  const cached = (await objectStore?.evictIdleCaches(now, options)) ?? 0;
  if (staging || cached)
    getLogger().info("home.cache.swept", {
      "home.staging.removed": staging,
      "home.cache.evicted": cached,
    });
}

export function homeCacheSweeper(home: LocalAgentHomeStore, options: HomeCacheOptions) {
  let lastCache: number | undefined;
  return async () => {
    const now = Date.now();
    if (lastCache !== undefined && now - lastCache < HOME_CACHE_SWEEP_INTERVAL_MS) return;
    lastCache = now;
    await sweepHomeCache(home, now, options);
  };
}

/** Only the reconciliation leader removes unowned disks and objects. */
export function homeStorageSweeper(home: AgentHomeStore, signal: AbortSignal) {
  const objectStore = unwrapObjectAgentHomeStore(home);
  if (!(home instanceof RemoteDiskAgentHomeStore) && !objectStore) return undefined;
  let lastDisks: number | undefined;
  let lastObjects: number | undefined;
  return async () => {
    if (signal.aborted) return;
    const now = Date.now();
    let firstError: unknown;
    if (
      home instanceof RemoteDiskAgentHomeStore &&
      (lastDisks === undefined || now - lastDisks >= SWEEP_INTERVAL_MS)
    ) {
      try {
        const removedDisks = await home.sweep(now, signal);
        lastDisks = now;
        if (removedDisks)
          getLogger().info("home.storage.swept", { "home.disks.removed": removedDisks });
      } catch (error) {
        firstError = error;
      }
    }
    if (
      !signal.aborted &&
      objectStore &&
      (lastObjects === undefined || now - lastObjects >= SWEEP_INTERVAL_MS)
    ) {
      try {
        const removedObjects = await objectStore.sweep(now, signal);
        lastObjects = now;
        if (removedObjects)
          getLogger().info("home.storage.swept", { "home.objects.removed": removedObjects });
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined && !signal.aborted) throw firstError;
  };
}
