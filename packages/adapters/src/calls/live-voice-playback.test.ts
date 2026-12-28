import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveVoicePlayback } from "./live-voice-playback.js";

const chunk = Buffer.alloc(4_800).toString("base64");

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Hands over chunks of 100 ms, each this long after the one before. */
function speak(playback: LiveVoicePlayback, ...chunks: [afterMs: number, pauseMs?: number][]) {
  for (const [afterMs, pauseMs] of chunks) {
    vi.advanceTimersByTime(afterMs);
    playback.modelSpoke(chunk, pauseMs);
  }
  return playback.summary()!;
}

it("counts the model's own delays once they use up what a player holds back", () => {
  const playback = new LiveVoicePlayback();
  expect(playback.summary()).toBeUndefined();
  expect(speak(playback, [0], [100], [190], [100])).toMatchObject({ speechMs: 400, modelGaps: 0 });
  // 90 ms are gone already, so 40 more leave a gap of 30.
  expect(speak(playback, [140])).toMatchObject({ gaps: 0, modelGaps: 1, modelGapMs: 30 });
});

it("takes a long wait for a new reply unless the model marks its pauses", () => {
  const playback = new LiveVoicePlayback();
  expect(speak(playback, [0], [100], [2_000])).toMatchObject({ modelGaps: 0 });
  expect(speak(playback, [500, 300], [0], [100])).toMatchObject({ modelGaps: 0 });
  // 200 ms were left to play.
  expect(speak(playback, [800])).toMatchObject({ modelGaps: 1, longestModelGapMs: 600 });
});

it("counts how much later than its pause the speech comes, unless the pause was cut short", () => {
  const playback = new LiveVoicePlayback();
  // The first chunk and its reserve last 200 ms, and the pause 300 more.
  expect(speak(playback, [0], [580, 300])).toMatchObject({ modelGaps: 0 });
  expect(speak(playback, [100], [900, 300])).toMatchObject({ modelGaps: 1, modelGapMs: 500 });
  expect(speak(playback, [100], [9_000, 1_000])).toMatchObject({ modelGaps: 1 });
});

it("starts over when the caller cuts the speech off", () => {
  const playback = new LiveVoicePlayback();
  // Ten seconds come at once, and the player drops what is left of them.
  playback.modelSpoke(Buffer.alloc(480_000).toString("base64"), 0);
  playback.cutOff();
  expect(speak(playback, [4_000])).toMatchObject({ modelGaps: 0 });
  // 200 ms were left to play.
  expect(speak(playback, [700])).toMatchObject({ modelGaps: 1, modelGapMs: 500 });
});

it("adds up what the caller heard, and takes only durations from a client", () => {
  const playback = new LiveVoicePlayback();
  playback.modelSpoke(chunk);
  for (const ms of [80.4, 200, -5, 0, Number.NaN, "90", undefined, 1e12]) {
    playback.callerHeardGap(ms, 60);
  }
  expect(playback.summary()).toMatchObject({
    gaps: 3,
    gapMs: 60_280,
    longestGapMs: 60_000,
    gapLateMs: 180,
  });
  // No later than the gap is long, and nothing that is no duration.
  for (const lateMs of [500, -5, Number.NaN, "90", undefined]) playback.callerHeardGap(100, lateMs);
  expect(playback.summary()).toMatchObject({ gaps: 8, gapLateMs: 280 });
});
