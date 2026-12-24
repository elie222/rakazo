import { describe, expect, it, vi } from "vitest";
import { cachedRead, withReadCache } from "./read-cache.js";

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
});
