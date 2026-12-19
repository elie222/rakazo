import { deferred } from "@rakazo/core/test-async";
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

it("keeps a cleared load from replacing or detaching the next load", async () => {
  const cache = createVoiceCatalogCache();
  const old = deferred<string>();
  const fresh = deferred<string>();
  const first = cache.get(["voices"], () => old.promise);
  cache.clear();
  const second = cache.get(["voices"], () => fresh.promise);
  old.resolve("old");
  await first;
  const third = cache.get(["voices"], async () => "duplicate");
  fresh.resolve("fresh");
  expect(await Promise.all([second, third])).toEqual(["fresh", "fresh"]);
});
