import { expect, it } from "vitest";
import { createVoiceCatalogCache } from "./voice-catalog-cache.js";

it("keeps credential IDs and model names separate even when they contain delimiters", async () => {
  const cache = createVoiceCatalogCache();
  const first = ["voices", "provider", "id", "a\0b"];
  const second = ["voices", "provider", "id\0a", "b"];
  const results = await Promise.all([
    cache.get(first, async () => ["first"]),
    cache.get(second, async () => ["second"]),
  ]);
  expect(results).toEqual([["first"], ["second"]]);
  expect(await cache.get(first, async () => [])).toEqual(["first"]);
});

it("does not share linked catalog reads across connection changes", async () => {
  const cache = createVoiceCatalogCache();
  const results = await Promise.all([
    cache.get(null, async () => ["before"]),
    cache.get(null, async () => ["after"]),
  ]);
  expect(results).toEqual([["before"], ["after"]]);
});
