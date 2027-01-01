import { expect, it } from "vitest";
import {
  beginDriverCall,
  finishQueryTiming,
  queryTiming,
  withQueryTiming,
} from "./query-timing.js";

it("counts overlapping calls once and clips in-flight work at the model boundary", () => {
  let now = 0;
  const timer = queryTiming(() => now);
  now = 2;
  const a = timer.begin();
  now = 4;
  timer.begin();
  now = 8;
  a?.();
  now = 11;
  expect(timer.finish()).toEqual({
    "run.setup_driver_calls": 2,
    "run.setup_driver_active_ms": 9,
    "run.setup_driver_idle_ms": 2,
  });
  expect(timer.begin()).toBeUndefined();
  expect(timer.finish()).toBeUndefined();
});

it("isolates concurrent runs and leaves uninstrumented work alone", async () => {
  expect(beginDriverCall()).toBeUndefined();
  await Promise.all(
    [1, 2].map((count) =>
      withQueryTiming(async () => {
        for (let i = 0; i < count; i++) beginDriverCall()?.();
        await Promise.resolve();
        expect(finishQueryTiming()?.["run.setup_driver_calls"]).toBe(count);
      }),
    ),
  );
});

it("separates the longest pool wait and session setup without summing overlapping work", () => {
  const timer = queryTiming(() => 20);
  timer.checkout(0, 16, false);
  timer.checkout(4, 9, true);
  timer.checkout(8, undefined, true);
  expect(timer.finish()).toMatchObject({
    "run.pool_checkouts": 3,
    "run.pool_failures": 2,
    "run.pool_max_wait_ms": 16,
    "run.pool_max_session_ms": 11,
  });
});
