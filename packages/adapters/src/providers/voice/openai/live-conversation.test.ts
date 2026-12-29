import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pcmMs } from "../../../voice/pcm-duration.js";
import { LiveConversation } from "./live-conversation.js";

/** What a player with a lead of 100 ms was given, and how long it had nothing to play. */
let played: { ms: number; pauseMs?: number }[];
let gapMs: number;
let interruptions: number;
let conversation: LiveConversation;

beforeEach(() => {
  vi.useFakeTimers();
  played = [];
  gapMs = 0;
  interruptions = 0;
  let playsUntil: number | undefined;
  conversation = new LiveConversation((event) => {
    if (event.type === "speech_started") interruptions++;
    if (event.type !== "audio") return;
    const { payload, pauseMs } = event;
    const ms = pcmMs(Buffer.from(payload, "base64"));
    played.push({ ms, ...(pauseMs === undefined ? {} : { pauseMs }) });
    const due = playsUntil === undefined ? Date.now() + 100 : playsUntil + (pauseMs ?? 0);
    gapMs += Math.max(0, Date.now() - due);
    playsUntil = Math.max(due, Date.now()) + ms;
  });
});
afterEach(() => void vi.useRealTimers());

/** A chunk of a 120 Hz tone, or of silence. */
const chunk = (level = 4_000, ms = 100) => {
  const pcm = Buffer.alloc(ms * 48);
  for (let i = 0; i < ms * 24; i++) pcm.writeInt16LE(i % 200 < 100 ? level : -level, i * 2);
  return pcm;
};
/** Plays chunks, with this long from each to the next. */
const speak = (everyMs: number, ...chunks: Buffer[]) => {
  for (const pcm of chunks) {
    conversation.play(pcm);
    vi.advanceTimersByTime(everyMs);
  }
};
/** The caller speaks for long enough to interrupt. */
const talkOver = () => {
  for (let i = 0; i < 13; i++) conversation.callerAudio(chunk(4_000, 10));
};

it("leaves no gap in speech that comes 4 % slower than it plays", () => {
  speak(104, ...Array.from({ length: 200 }, () => chunk()));
  expect(gapMs).toBe(0);
});

it("leaves no gap when a chunk comes late early in a reply", () => {
  speak(100, chunk(), chunk());
  speak(300, chunk());
  speak(100, chunk(), chunk());
  expect(gapMs).toBe(0);
});

it("gives a short reply once its reserve would be over, and at the latest when the call ends", () => {
  speak(0, chunk());
  vi.advanceTimersByTime(299);
  expect(played).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(played).toEqual([{ ms: 100, pauseMs: 1_000 }]);

  speak(0, ...Array.from({ length: 6 }, () => chunk(0)), chunk());
  expect(played.splice(0)).toHaveLength(5);
  conversation.ended(undefined);
  expect(played).toEqual([{ ms: 200, pauseMs: 100 }]);
});

it("counts the wait for the reserve as part of the pause before it", () => {
  speak(
    100,
    ...Array.from({ length: 5 }, () => chunk()),
    ...Array.from({ length: 7 }, () => chunk(0)),
  );
  played = [];
  // The quiet chunk before the speech is given with it, so 200 ms were left out.
  speak(100, chunk(), chunk());
  expect(played).toEqual([{ ms: 300, pauseMs: 300 }]);
  expect(gapMs).toBe(0);
});

it("drops the gathered start of a speech when the caller talks over it", () => {
  speak(0, chunk());
  talkOver();
  vi.advanceTimersByTime(1_000);
  expect(played).toEqual([]);
});

it("lets the caller interrupt speech that still plays after the model went quiet", () => {
  const reply = [
    ...Array.from({ length: 10 }, () => chunk()),
    ...Array.from({ length: 5 }, () => chunk(0)),
  ];
  speak(0, ...reply);
  vi.advanceTimersByTime(900);
  talkOver();
  expect(interruptions).toBe(1);

  // The next reply is played, and once its speech is over there is nothing to interrupt.
  played = [];
  speak(0, ...reply);
  expect(played).not.toEqual([]);
  vi.advanceTimersByTime(1_000);
  talkOver();
  expect(interruptions).toBe(1);
});
