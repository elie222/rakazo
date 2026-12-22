import { deferred, flush } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import type { BaseSnapshotStatus } from "./computer-base-snapshot.js";
import { BaseSnapshotCache } from "./computer-base-snapshot.js";

function setup() {
  const saved = deferred();
  const build = vi.fn(() => saved.promise);
  const cache = new BaseSnapshotCache({
    provider: "test",
    name: "base",
    build,
    warnMissingOnce: true,
  });
  const signal = new AbortController().signal;
  const late = deferred<BaseSnapshotStatus>();
  const pending = cache.current(signal, () => late.promise);
  return { cache, signal, late, pending, saved, build };
}

it("ignores an absent lookup that finishes after another caller built the snapshot", async () => {
  const { cache, signal, late, pending, saved, build } = setup();
  await cache.current(signal, async () => "absent");
  saved.resolve();
  await flush();
  late.resolve("absent");
  await pending;
  expect(build).toHaveBeenCalledTimes(1);
});

it("does not restore a lost snapshot from a lookup that predates the loss", async () => {
  const { cache, signal, late, pending, saved } = setup();
  await cache.current(signal, async () => "ready");
  cache.lost();
  late.resolve("ready");
  expect(await pending).toBeUndefined();
  expect(await cache.current(signal, async () => "ready")).toBeUndefined();
  saved.resolve();
  await flush();
});

it("keeps the failed build cooldown when an older lookup fails", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { cache, signal, late, pending, saved, build } = setup();
    await cache.current(signal, async () => "absent");
    saved.reject(new Error("build failed"));
    await flush();
    late.reject(new Error("lookup failed"));
    await pending;
    vi.advanceTimersByTime(60_000);
    await cache.current(signal, async () => "absent");
    expect(build).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
