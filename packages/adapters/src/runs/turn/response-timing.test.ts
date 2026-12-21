import { expect, it } from "vitest";
import { responseTiming } from "./response-timing.js";

it("keeps first deltas separate from text and counts subsequent calls", () => {
  let time = 120;
  const timing = responseTiming(new Date(100), () => time++);
  for (const stage of [
    "context_ready",
    "model_request",
    "first_delta",
    "model_request",
    "first_delta",
    "first_text",
    "first_text",
    "runtime_done",
    "checkpoint_start",
    "checkpoint_done",
  ] as const)
    timing.mark(stage);
  expect(
    timing.finish(() => {
      throw Error("unexpected late timing");
    }),
  ).toEqual({
    "run.context_ready_ms": 20,
    "run.model_request_ms": 21,
    "run.first_delta_ms": 22,
    "run.first_text_ms": 23,
    "run.runtime_done_ms": 24,
    "run.checkpoint_start_ms": 25,
    "run.checkpoint_done_ms": 26,
    "run.model_calls": 2,
  });
});

it("reports a detached save once after the turn has already returned", () => {
  let now = 120;
  const timing = responseTiming(new Date(100), () => now);
  timing.mark("checkpoint_start");
  const late: Record<string, number>[] = [];
  const summary = timing.finish((fields) => late.push(fields));
  expect(summary).not.toHaveProperty("run.checkpoint_done_ms");
  expect(late).toHaveLength(0);
  now += 158000;
  timing.mark("checkpoint_done");
  timing.mark("checkpoint_done");
  expect(late).toEqual([{ "run.checkpoint_start_ms": 20, "run.checkpoint_done_ms": 158020 }]);
});
