import { describe, expect, it } from "vitest";
import { beginMeetingCapture, voiceWorkInProgress } from "./call-activity";

describe("beginMeetingCapture", () => {
  it("throws immediately when given an already-aborted signal without wedging meeting state", () => {
    const aborted = new AbortController();
    const reason = new Error("already aborted");
    aborted.abort(reason);

    expect(() => beginMeetingCapture(() => {}, aborted.signal)).toThrow(reason);
    expect(voiceWorkInProgress()).toBe(false);

    const active = new AbortController();
    try {
      expect(() => beginMeetingCapture(() => {}, active.signal)).not.toThrow();
      expect(voiceWorkInProgress()).toBe(true);
    } finally {
      active.abort();
    }
    expect(voiceWorkInProgress()).toBe(false);
  });
});
