import { expect, it, vi } from "vitest";
import { sweepHomeObjects } from "./home-object-sweep.js";
import { MemoryObjectStorage } from "./object-storage.test-support.js";

it("bounds cleanup across sweeps without deleting on an interrupted listing", async () => {
  const storage = new MemoryObjectStorage();
  const entry = { bytes: Buffer.from("x"), lastModified: new Date(0) };
  const owner = `rev-1-${"a".repeat(32)}`;
  const kept = `homes/home/blocks/${owner}/00000000-0000-4000-8000-000000000000`;
  storage.objects.set(kept, entry);
  for (let i = 0; i < 10_001; i++) storage.objects.set(`homes/home/rev-old-${i}`, entry);
  const records = {
    revisions: vi.fn(async () => new Map([["home", new Set([`${owner}-b1-${owner}`])]])),
  };
  const list = storage.list.bind(storage);
  const sweep = () => sweepHomeObjects(storage, records, 2 * 86_400_000);
  storage.list = async function* (prefix) {
    yield* list(prefix);
    throw new Error("listing interrupted");
  };
  await expect(sweep()).rejects.toThrow("listing interrupted");
  expect(storage.objects.size).toBe(10_002);
  expect(records.revisions).toHaveBeenCalled();
  storage.list = list;
  expect(await sweep()).toBe(10_000);
  expect(await sweep()).toBe(1);
  expect([...storage.objects.keys()]).toEqual([kept]);
});
