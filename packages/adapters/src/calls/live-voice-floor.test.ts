import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveVoiceFloor } from "./live-voice-floor.js";

const SECOND_OF_AUDIO = Buffer.alloc(48_000).toString("base64");

let floor: LiveVoiceFloor;
let said: string[];
beforeEach(() => {
  vi.useFakeTimers();
  floor = new LiveVoiceFloor();
  said = [];
});
afterEach(() => vi.useRealTimers());

const speak = (text: string, unprompted = true, stillTrue = () => true) =>
  floor.speak({ say: () => void said.push(text), unprompted, stillTrue });

it("says nothing over a caller who pauses between words, and a reply before other news", () => {
  floor.callerSpoke();
  speak("late result");
  speak("reply", false);
  for (let word = 0; word < 10; word += 1) {
    vi.advanceTimersByTime(900);
    floor.callerSpoke();
  }
  expect(said).toEqual([]);
  vi.advanceTimersByTime(1_000);
  expect(said).toEqual(["reply"]);
  vi.advanceTimersByTime(5_000);
  expect(said).toEqual(["reply", "late result"]);
});

it("keeps news back until audio sent ahead of time has played", () => {
  for (let second = 0; second < 5; second += 1) floor.modelSpoke(SECOND_OF_AUDIO);
  speak("late result");
  vi.advanceTimersByTime(5_000);
  expect(said).toEqual([]);
  vi.advanceTimersByTime(1_000);
  expect(said).toEqual(["late result"]);
});

it("waits for the end of speech a provider announced, but not forever", () => {
  floor.callerStarted();
  speak("first");
  vi.advanceTimersByTime(10_000);
  expect(said).toEqual([]);
  floor.callerFinished();
  speak("second");
  vi.advanceTimersByTime(10_000);
  expect(said).toEqual(["first", "second"]);

  floor.callerStarted();
  speak("after a cough");
  vi.advanceTimersByTime(20_000);
  expect(said.at(-1)).toBe("after a cough");
});

it("drops news that is no longer true, and everything once the call ends", () => {
  let waits = true;
  floor.callerSpoke();
  speak("needs you", true, () => waits);
  waits = false;
  vi.advanceTimersByTime(10_000);
  floor.callerSpoke();
  speak("result");
  floor.end();
  vi.advanceTimersByTime(10_000);
  expect(said).toEqual([]);
});

it("holds a second reply through startup and playback of the first", () => {
  speak("first", false);
  speak("second", false);
  expect(said).toEqual(["first"]);
  vi.advanceTimersByTime(1_900);
  floor.modelSpoke(SECOND_OF_AUDIO);
  vi.advanceTimersByTime(500);
  expect(said).toEqual(["first"]);
  vi.advanceTimersByTime(600);
  expect(said).toEqual(["first", "second"]);
});

it("waits for missed audio to finish replaying before answering on reconnect", () => {
  floor.hold();
  speak("answer", false);
  floor.release({ catchUpMs: 0, replayMs: 700 });
  vi.advanceTimersByTime(699);
  expect(said).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(said).toEqual(["answer"]);
});

it("releases a queued reply when the caller finishes without another enqueue", () => {
  floor.callerStarted();
  speak("answer", false);
  vi.advanceTimersByTime(500);
  expect(said).toEqual([]);
  floor.callerFinished();
  vi.advanceTimersByTime(0);
  expect(said).toEqual(["answer"]);
});

it.each(["speech", "replay"])("uses the caller pause after interrupting %s", (source) => {
  if (source === "speech") floor.callerStarted();
  else floor.hold();
  speak("answer", false);
  if (source === "replay") floor.release({ catchUpMs: 0, replayMs: 5_000 });
  floor.callerSpoke();
  floor.stopReplay();
  vi.advanceTimersByTime(999);
  expect(said).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(said).toEqual(["answer"]);
});
