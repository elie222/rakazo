import { createHash } from "node:crypto";

const VOICE_CATALOG_TTL_MS = 2 * 60_000;
const VOICE_CATALOG_MAX_ENTRIES = 64;
const VOICE_CATALOG_MAX_BYTES = 4 * 1024 * 1024;

export function createVoiceCatalogCache(ttlMs = VOICE_CATALOG_TTL_MS) {
  const entries = new Map<string, { value: unknown; bytes: number; expiresAt: number }>();
  const inFlight = new Map<string, Promise<unknown>>();
  let totalBytes = 0;
  let generation = 0;

  function cacheKey(parts: readonly (string | undefined)[]) {
    const hash = createHash("sha256");
    for (const part of parts) hash.update(`${part ?? ""}\0`);
    return hash.digest("hex");
  }

  function remove(key: string) {
    const existing = entries.get(key);
    if (!existing) return;
    totalBytes -= existing.bytes;
    entries.delete(key);
  }

  async function get<T>(
    parts: readonly (string | undefined)[],
    load: () => Promise<T>,
  ): Promise<T> {
    const key = cacheKey(parts);
    const now = Date.now();
    const cached = entries.get(key);
    if (cached && cached.expiresAt > now) {
      entries.delete(key);
      entries.set(key, cached);
      return cached.value as T;
    }
    if (cached) remove(key);
    const pending = inFlight.get(key);
    if (pending) return pending as Promise<T>;
    const gen = generation;
    const promise = load()
      .then((value) => {
        if (gen !== generation) return value;
        const bytes = Buffer.byteLength(JSON.stringify(value) ?? "");
        if (bytes <= VOICE_CATALOG_MAX_BYTES) {
          remove(key);
          while (
            (entries.size >= VOICE_CATALOG_MAX_ENTRIES ||
              totalBytes + bytes > VOICE_CATALOG_MAX_BYTES) &&
            entries.size > 0
          ) {
            const oldest = entries.keys().next().value;
            if (oldest === undefined) break;
            remove(oldest);
          }
          entries.set(key, { value, bytes, expiresAt: Date.now() + ttlMs });
          totalBytes += bytes;
        }
        return value;
      })
      .finally(() => {
        if (inFlight.get(key) === promise) {
          inFlight.delete(key);
        }
      });
    inFlight.set(key, promise);
    return promise;
  }

  function clear() {
    generation += 1;
    inFlight.clear();
    entries.clear();
    totalBytes = 0;
  }

  return { get, clear };
}
