import { createHash } from "node:crypto";

const VOICE_CATALOG_TTL_MS = 5 * 60_000;
const VOICE_CATALOG_MAX_ENTRIES = 256;

export function createVoiceCatalogCache(ttlMs = VOICE_CATALOG_TTL_MS) {
  const entries = new Map<string, { value: unknown; expiresAt: number }>();
  const inFlight = new Map<string, Promise<unknown>>();

  function cacheKey(parts: readonly (string | undefined)[]) {
    const hash = createHash("sha256");
    for (const part of parts) hash.update(`${part ?? ""}\0`);
    return hash.digest("hex");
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
    const pending = inFlight.get(key);
    if (pending) return pending as Promise<T>;
    const promise = load()
      .then((value) => {
        entries.delete(key);
        entries.set(key, { value, expiresAt: Date.now() + ttlMs });
        while (entries.size > VOICE_CATALOG_MAX_ENTRIES) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          entries.delete(oldest);
        }
        return value;
      })
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, promise);
    return promise;
  }

  return { get };
}
