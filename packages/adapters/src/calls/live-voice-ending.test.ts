import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveVoiceEnding } from "./live-voice-ending.js";

const end = {
  callId: "d1",
  run: { id: "run", trigger: "user" },
  title: "Weather",
  farewell: "Talk soon!",
};
let said: string[];
let hungUp: boolean;
let askedAgain: string[];
let call: LiveVoiceEnding;

beforeEach(() => {
  vi.useFakeTimers();
  said = [];
  hungUp = false;
  askedAgain = [];
  call = new LiveVoiceEnding({
    sayFarewell: ({ farewell }) => void said.push(farewell),
    hangUpAfterWords: (stillTrue) => {
      hungUp = stillTrue();
    },
    askAgain: ({ callId }) => void askedAgain.push(callId),
  });
});
afterEach(() => vi.useRealTimers());

it("hangs up after the farewell and a few seconds without a word", () => {
  call.heard("Goodbye.");
  call.request(end);
  expect(said).toEqual(["Talk soon!"]);
  vi.advanceTimersByTime(3_999);
  expect(hungUp).toBe(false);
  vi.advanceTimersByTime(1);
  expect(hungUp).toBe(true);
});

it("stays on the line when the caller goes on, until the next end_call", () => {
  call.request(end);
  vi.advanceTimersByTime(3_000);
  call.speaking();
  vi.advanceTimersByTime(60_000);
  call.heard("No, I meant my neighbour.");
  vi.advanceTimersByTime(60_000);
  expect(hungUp).toBe(false);
  expect(call.pending).toBeUndefined();
  call.heard("Really.");
  expect(askedAgain).toEqual(["d1"]);

  call.request(end);
  vi.advanceTimersByTime(4_000);
  expect(hungUp).toBe(true);
});

it("still ends the call when the caller only says goodbye back", () => {
  call.request(end);
  call.speaking();
  call.heard("Bye!");
  vi.advanceTimersByTime(4_000);
  expect(hungUp).toBe(true);
});

it("does not wait for a caller who asked to hang up", () => {
  call.heard("Thanks, you can hang up.");
  call.request(end);
  vi.advanceTimersByTime(0);
  expect(said).toEqual(["Talk soon!"]);
  expect(hungUp).toBe(true);
});
