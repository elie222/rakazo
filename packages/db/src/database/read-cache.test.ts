import { describe, expect, it, vi } from "vitest";
import {
  cachedRead,
  evictReadCache,
  snapshotReadCache,
  withReadCache,
  withReadCacheSeed,
} from "./read-cache.js";

describe("withReadCache", () => {
  it("deduplicates concurrent and repeated reads per client within a scope and isolates scopes", async () => {
    const dbA = { id: "a" };
    const dbB = { id: "b" };
    const loadA = vi.fn(async () => "value-a");
    const loadB = vi.fn(async () => "value-b");

    await withReadCache(async () => {
      const [first, second, otherDb] = await Promise.all([
        cachedRead(dbA, "k", loadA),
        cachedRead(dbA, "k", loadA),
        cachedRead(dbB, "k", loadB),
      ]);
      expect(first).toBe("value-a");
      expect(second).toBe("value-a");
      expect(otherDb).toBe("value-b");
      expect(await cachedRead(dbA, "k", loadA)).toBe("value-a");
    });

    expect(loadA).toHaveBeenCalledTimes(1);
    expect(loadB).toHaveBeenCalledTimes(1);

    // Outside the scope, reads run directly again.
    expect(await cachedRead(dbA, "k", loadA)).toBe("value-a");
    expect(loadA).toHaveBeenCalledTimes(2);
  });

  it("evicts rejected promises so subsequent retries execute again", async () => {
    const db = {};
    const load = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce("recovered");

    await withReadCache(async () => {
      await expect(cachedRead(db, "k", load)).rejects.toThrow("transient");
      expect(await cachedRead(db, "k", load)).toBe("recovered");
    });

    expect(load).toHaveBeenCalledTimes(2);
  });

  it("snapshots a scope into an isolated seeded scope and supports targeted eviction", async () => {
    const db = {};
    let version = 1;
    const load = vi.fn(async () => `v${version++}`);

    let snapshot: ReturnType<typeof snapshotReadCache>;
    await withReadCache(async () => {
      expect(await cachedRead(db, "k", load)).toBe("v1");
      snapshot = snapshotReadCache();
      evictReadCache(db, "k");
      expect(await cachedRead(db, "k", load)).toBe("v2");
    });

    expect(snapshot).toBeDefined();
    await withReadCache(async () => {
      // Seeded scope sees the snapshotted entry, isolated from later parent mutations.
      expect(await cachedRead(db, "k", load)).toBe("v1");
      // New writes in the seeded scope do not leak back into the snapshot.
      expect(await cachedRead(db, "other", load)).toBe("v3");
    }, snapshot);

    await withReadCache(async () => {
      expect(await cachedRead(db, "other", load)).toBe("v4");
    }, snapshot);

    expect(load).toHaveBeenCalledTimes(4);
  });

  it("consumes a pending seed only inside the first withReadCache scope and leaves outer reads uncached", async () => {
    const db = {};
    let version = 1;
    const load = vi.fn(async () => `v${version++}`);

    let snapshot: ReturnType<typeof snapshotReadCache>;
    await withReadCache(async () => {
      expect(await cachedRead(db, "k", load)).toBe("v1");
      snapshot = snapshotReadCache();
    });

    await withReadCacheSeed(snapshot, async () => {
      // Assembly enters withReadCache and reuses the handoff snapshot.
      await withReadCache(async () => {
        expect(await cachedRead(db, "k", load)).toBe("v1");
      });
      // After assembly exits, later reads (such as mid-run permission checks) hit the DB directly.
      expect(await cachedRead(db, "k", load)).toBe("v2");
      expect(await cachedRead(db, "k", load)).toBe("v3");
      // A second withReadCache does not re-consume the already-used seed.
      await withReadCache(async () => {
        expect(await cachedRead(db, "k", load)).toBe("v4");
      });
    });

    expect(load).toHaveBeenCalledTimes(4);
  });
});
