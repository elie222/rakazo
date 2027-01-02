import { describe, expect, it } from "vitest";
import {
  replyStartScrollTop,
  transcriptCanSnapAfterFrame,
  transcriptIsNearEnd,
  transcriptMovedDown,
  transcriptReaderLeft,
} from "./transcript-scroll.js";

describe("transcriptIsNearEnd", () => {
  it("follows only while the viewport is within 80px of the latest message", () => {
    expect(transcriptIsNearEnd({ scrollHeight: 1_000, scrollTop: 421, clientHeight: 500 })).toBe(
      true,
    );
    expect(transcriptIsNearEnd({ scrollHeight: 1_000, scrollTop: 420, clientHeight: 500 })).toBe(
      false,
    );
  });
});

describe("transcriptCanSnapAfterFrame", () => {
  it("does not snap after the reader moves while the frame is queued", () => {
    const transcript = { scrollTop: 950 };
    expect(transcriptCanSnapAfterFrame(transcript, transcript, 950)).toBe(true);
    transcript.scrollTop = 920;
    expect(transcriptCanSnapAfterFrame(transcript, transcript, 950)).toBe(false);
  });

  it("does not snap a replacement transcript", () => {
    const queuedTranscript = { scrollTop: 950 };
    const replacementTranscript = { scrollTop: 950 };
    expect(transcriptCanSnapAfterFrame(replacementTranscript, queuedTranscript, 950)).toBe(false);
  });
});

describe("transcriptMovedDown", () => {
  it("does not treat an uninitialized baseline as downward movement", () => {
    expect(transcriptMovedDown(null, 920)).toBe(false);
    expect(transcriptMovedDown(950, 920)).toBe(false);
    expect(transcriptMovedDown(920, 950)).toBe(true);
  });
});

describe("replyStartScrollTop", () => {
  const view = (scrollHeight: number) => ({
    scrollHeight,
    scrollTop: 300,
    clientHeight: 500,
    getBoundingClientRect: () => ({ top: 100 }) as DOMRect,
  });
  const row = { getBoundingClientRect: () => ({ top: 400 }) as DOMRect };

  it("keeps following while the reply's first line would stay in view at the end", () => {
    expect(replyStartScrollTop(view(1_036), row, 64)).toBeNull();
  });

  it("stops with the reply's first line under the top padding once it would scroll away", () => {
    expect(replyStartScrollTop(view(1_037), row, 64)).toBe(536);
  });
});

describe("transcriptReaderLeft", () => {
  it("takes any move for the reader while the chat keeps its size", () => {
    expect(transcriptReaderLeft(500, 500, false)).toBe(false);
    expect(transcriptReaderLeft(500, 540, false)).toBe(true);
    expect(transcriptReaderLeft(500, 480, false)).toBe(true);
  });

  it("takes only a real scroll up for the reader while the chat changes size", () => {
    expect(transcriptReaderLeft(500, 1_200, true)).toBe(false);
    expect(transcriptReaderLeft(500, 480, true)).toBe(false);
    expect(transcriptReaderLeft(500, 100, true)).toBe(true);
    expect(transcriptReaderLeft(null, 100, true)).toBe(false);
  });
});
