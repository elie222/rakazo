import { describe, expect, it } from "vitest";
import { estimateSpecWeight, packShardSpecs, parseShard } from "./e2e-shards.js";

describe("e2e balanced sharding", () => {
  it("parses valid shards and rejects out-of-range inputs", () => {
    expect(parseShard("3/6")).toEqual({ index: 3, total: 6 });
    expect(parseShard("0/6")).toBeNull();
    expect(parseShard("7/6")).toBeNull();
    expect(parseShard("bad")).toBeNull();
  });

  it("assigns every spec to exactly one shard and balances heavy specs across buckets", () => {
    const specs = [
      { file: "a/heavy-1.spec.ts", weight: 100 },
      { file: "a/heavy-2.spec.ts", weight: 95 },
      { file: "a/heavy-3.spec.ts", weight: 90 },
      { file: "b/light-1.spec.ts", weight: 10 },
      { file: "b/light-2.spec.ts", weight: 10 },
      { file: "b/light-3.spec.ts", weight: 10 },
    ];
    const shards = [1, 2, 3].map((i) => packShardSpecs(specs, i, 3));
    const flattened = shards.flat().sort();
    expect(flattened).toEqual(specs.map((s) => s.file).sort());
    // Each shard gets one heavy spec instead of clustering all three in shard 1.
    for (const shard of shards) {
      expect(shard.filter((f) => f.includes("heavy"))).toHaveLength(1);
    }
  });

  it("weights browser-heavy specs higher than short in-process specs", () => {
    const heavy = Array.from({ length: 20 }, () => 'await page.click("button");').join("\n");
    const light = "expect(200).toBe(200);";
    expect(estimateSpecWeight(heavy)).toBeGreaterThan(estimateSpecWeight(light) * 5);
  });
});
