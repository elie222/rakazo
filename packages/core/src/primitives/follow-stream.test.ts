import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "./async.test-support.js";
import {
  followStream,
  readWhenSpaceAvailable,
  signalSpaceAvailabilityChange,
} from "./follow-stream.js";

// Retry waits are jittered; pin them to their unjittered values.
beforeEach(() => {
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A stream that stays open until `end` resolves it with no more frames. */
function heldStream() {
  const next = deferred<IteratorResult<never>>();
  return {
    stream: { [Symbol.asyncIterator]: () => ({ next: () => next.promise }) },
    end: () => next.resolve({ done: true, value: undefined }),
  };
}

it("backs off exponentially while opens keep failing, up to the cap", async () => {
  vi.useFakeTimers();
  const open = vi.fn(async () => {
    throw new Error("Down");
  });
  const stop = followStream(open, () => {});
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(open).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(4);
    // 8 s, then 16 s, then every later wait sits at the 30 s cap.
    await vi.advanceTimersByTimeAsync(8_000);
    expect(open).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(open).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(open).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(open).toHaveBeenCalledTimes(8);
  } finally {
    stop();
    await vi.advanceTimersByTimeAsync(0);
  }
});

it("waits as long as a failed open's asked-for retry, past the backoff cap", async () => {
  vi.useFakeTimers();
  const open = vi.fn(async () => {
    throw Object.assign(new Error("Slow down"), { retryAfterMs: 45_000 });
  });
  const stop = followStream(open, () => {});
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    await vi.advanceTimersByTimeAsync(0);
  }
});

it("starts its backoff over after a stream opened and then dropped", async () => {
  vi.useFakeTimers();
  const live = heldStream();
  let attempts = 0;
  const open = vi.fn(async (): Promise<AsyncIterable<never>> => {
    attempts += 1;
    // Only the third attempt opens; the one after the clean drop fails again.
    if (attempts !== 3) throw new Error("Down");
    return live.stream;
  });
  const stop = followStream(open, () => {});
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(open).toHaveBeenCalledTimes(3);
    // The opened stream ends cleanly; the next open follows at once.
    live.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(4);
    // The outage starts from the first wait again, not from the earlier failures.
    await vi.advanceTimersByTimeAsync(999);
    expect(open).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(5);
  } finally {
    stop();
    await vi.advanceTimersByTimeAsync(0);
  }
});

it("gives up on a forbidden refusal once, without reopening", async () => {
  vi.useFakeTimers();
  const open = vi.fn().mockRejectedValue(Object.assign(new Error("forbidden"), { status: 403 }));
  const onRefused = vi.fn();
  followStream(open, () => {}, onRefused);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(open).toHaveBeenCalledTimes(1);
  expect(onRefused).toHaveBeenCalledTimes(1);
});

it("retries a server error instead of giving up", async () => {
  vi.useFakeTimers();
  const open = vi.fn().mockRejectedValue(Object.assign(new Error("unavailable"), { status: 500 }));
  const onRefused = vi.fn();
  const stop = followStream(open, () => {}, onRefused);
  await vi.advanceTimersByTimeAsync(10_000);
  stop();
  expect(open.mock.calls.length).toBeGreaterThan(1);
  expect(onRefused).not.toHaveBeenCalled();
});

it("waits for an organization change after a pause and stops on a real refusal", async () => {
  vi.useFakeTimers();
  const refused = vi.fn();
  const open = vi
    .fn()
    .mockRejectedValueOnce({ status: 403, code: "SPACE_PAUSED" })
    .mockRejectedValue({ status: 403, code: "FORBIDDEN" });
  const stop = followStream(open, () => {}, refused);
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(open).toHaveBeenCalledOnce();
    expect(refused).not.toHaveBeenCalled();
    signalSpaceAvailabilityChange();
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(2);
    expect(refused).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it("retries a paused read when resume raced the response and stops waiting on abort", async () => {
  const controller = new AbortController();
  const read = vi.fn(async () => {
    if (read.mock.calls.length === 1) signalSpaceAvailabilityChange();
    throw { code: "SPACE_PAUSED" };
  });
  const pending = readWhenSpaceAvailable(read, controller.signal);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  signalSpaceAvailabilityChange();
  expect(read).toHaveBeenCalledTimes(2);
});

it.each(["opening", "frame"] as const)(
  "does not pull another frame after stopping during %s",
  async (when) => {
    vi.useFakeTimers();
    const pulled = vi.fn();
    async function* stream() {
      pulled();
      yield 1;
      pulled();
      yield 2;
    }
    const stop = followStream(
      async () => stream(),
      () => stop(),
    );
    if (when === "opening") stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(pulled).toHaveBeenCalledTimes(when === "opening" ? 0 : 1);
  },
);

it("resets failed opens when a live stream pauses before the next attempt", async () => {
  vi.useFakeTimers();
  async function* paused() {
    yield 1;
    throw { code: "SPACE_PAUSED", status: 403 };
  }
  const open = vi
    .fn()
    .mockRejectedValueOnce(new Error("Down"))
    .mockResolvedValueOnce(paused())
    .mockRejectedValue(new Error("Down"));
  const stop = followStream(open, () => {});
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(open).toHaveBeenCalledTimes(2);
    signalSpaceAvailabilityChange();
    await vi.advanceTimersByTimeAsync(999);
    expect(open).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(open).toHaveBeenCalledTimes(4);
  } finally {
    stop();
  }
});
