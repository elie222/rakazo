import { expect, it } from "vitest";
import { createVoiceCatalogCache } from "./voice-catalog-cache.js";

it("keeps credentials and model names separate even when they contain delimiters", async () => {
  const cache = createVoiceCatalogCache();
  const first = ["voices", "provider", "key", "a\0b"];
  const second = ["voices", "provider", "key\0a", "b"];
  const results = await Promise.all([
    cache.get(first, async () => ["first"]),
    cache.get(second, async () => ["second"]),
  ]);
  expect(results).toEqual([["first"], ["second"]]);
  expect(await cache.get(first, async () => [])).toEqual(["first"]);
});
