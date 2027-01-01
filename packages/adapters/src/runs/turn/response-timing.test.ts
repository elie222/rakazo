import { expect, it } from "vitest";
import { responseTiming } from "./response-timing.js";

const dispatch = { dispatchedAt: 90, lookupDone: 95, claimedAt: 105, sentAt: 80 };

it("keeps first deltas separate from text and counts subsequent calls", () => {
  let time = 120;
  const timing = responseTiming(new Date(100), dispatch, () => time++);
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
    "run.lookup_ms": 5,
    "run.claim_ms": 10,
    "run.attempt_to_model_ms": 31,
    "run.send_to_model_ms": 41,
    "run.model_to_first_delta_ms": 1,
    "run.model_to_first_text_ms": 2,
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
  const timing = responseTiming(new Date(100), dispatch, () => now);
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

it("keeps the original run clock separate from a resumed attempt", () => {
  const timing = responseTiming(
    new Date(100),
    { ...dispatch, dispatchedAt: 10000, lookupDone: 10010, claimedAt: 10015 },
    () => 10040,
  );
  timing.mark("model_request");
  const summary = timing.finish(() => {});
  expect(summary).toMatchObject({
    "run.model_request_ms": 9940,
    "run.attempt_to_model_ms": 40,
    "run.send_to_model_ms": 9960,
  });
  expect(summary).not.toHaveProperty("run.model_to_first_text_ms");
});

it("reports time to the first transport call independently of model retries", () => {
  let now = 120;
  const timing = responseTiming(new Date(100), dispatch, () => now);
  timing.mark("model_request");
  now += 12;
  timing.mark("model_fetch");
  now += 100;
  timing.mark("model_fetch");
  expect(timing.finish(() => {})).toMatchObject({
    "run.model_request_to_fetch_ms": 12,
    "run.send_to_fetch_ms": 52,
    "run.model_calls": 1,
  });
});
