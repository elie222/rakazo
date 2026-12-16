import { describe, expect, it, vi } from "vitest";
import { createVoiceCatalogCache } from "./voice-catalog-cache";

describe("createVoiceCatalogCache", () => {
  it("does not cache stale in-flight results or reuse stale promises after clear()", async () => {
    const cache = createVoiceCatalogCache(60_000);
    const first = Promise.withResolvers<string[]>();
    const second = Promise.withResolvers<string[]>();

    const loadFirst = vi.fn(() => first.promise);
    const loadSecond = vi.fn(() => second.promise);
    const loadThird = vi.fn(async () => ["should-not-run"]);

    const firstGet = cache.get(["provider", "acct"], loadFirst);
    cache.clear();

    const secondGet = cache.get(["provider", "acct"], loadSecond);
    expect(loadSecond).toHaveBeenCalledTimes(1);

    first.resolve(["stale"]);
    await expect(firstGet).resolves.toEqual(["stale"]);

    // Resolving the stale load must not overwrite or evict the post-clear in-flight entry.
    second.resolve(["fresh"]);
    await expect(secondGet).resolves.toEqual(["fresh"]);

    // Cache now holds the fresh post-clear value, not the stale one.
    await expect(cache.get(["provider", "acct"], loadThird)).resolves.toEqual(["fresh"]);
    expect(loadThird).not.toHaveBeenCalled();
  });

  it("does not populate entries when a pre-clear load resolves with no concurrent get()", async () => {
    const cache = createVoiceCatalogCache(60_000);
    const first = Promise.withResolvers<string[]>();
    const loadSecond = vi.fn(async () => ["fresh"]);

    const firstGet = cache.get(["provider", "acct"], () => first.promise);
    cache.clear();

    first.resolve(["stale"]);
    await expect(firstGet).resolves.toEqual(["stale"]);

    await expect(cache.get(["provider", "acct"], loadSecond)).resolves.toEqual(["fresh"]);
    expect(loadSecond).toHaveBeenCalledTimes(1);
  });
});
