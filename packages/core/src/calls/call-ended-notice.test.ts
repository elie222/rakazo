import { afterEach, expect, it, vi } from "vitest";
import { createCallEndedNoticeStore } from "./call-ended-notice.js";
import { CALL_ENDED_HOLD_MS } from "./call-session.js";

afterEach(() => {
  vi.useRealTimers();
});

it("keeps the notice for the hold, then clears it", async () => {
  vi.useFakeTimers();
  const ended = createCallEndedNoticeStore<{ botId: string }>(CALL_ENDED_HOLD_MS);
  const seen: Array<string | null> = [];
  ended.subscribe(() => {
    seen.push(ended.get()?.botId ?? null);
  });

  ended.announce({ botId: "bot-1" });
  expect(ended.get()).toEqual({ botId: "bot-1" });

  await vi.advanceTimersByTimeAsync(CALL_ENDED_HOLD_MS);
  expect(ended.get()).toBeNull();
  expect(seen).toEqual(["bot-1", null]);
});

it("drops a previous hold when a new notice starts or the notice is cleared", async () => {
  vi.useFakeTimers();
  const ended = createCallEndedNoticeStore<{ botId: string }>(CALL_ENDED_HOLD_MS);
  const onChange = vi.fn();
  ended.subscribe(onChange);

  ended.announce({ botId: "bot-1" });
  ended.announce({ botId: "bot-2" });
  await vi.advanceTimersByTimeAsync(CALL_ENDED_HOLD_MS - 1);
  expect(ended.get()).toEqual({ botId: "bot-2" });

  ended.clear();
  await vi.advanceTimersByTimeAsync(CALL_ENDED_HOLD_MS);
  expect(ended.get()).toBeNull();
  expect(onChange).toHaveBeenCalledTimes(3);
});
