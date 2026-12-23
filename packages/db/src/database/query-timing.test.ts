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
