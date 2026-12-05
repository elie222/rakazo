import { describe, expect, it } from "vitest";
import {
  formatSpeechRate,
  nextSpeechRate,
  SPEECH_RATES,
  speechRatePreference,
} from "./speech-rate.js";

describe("speechRatePreference", () => {
  it("reads back every speed it saves, and saves the normal speed as nothing", () => {
    for (const rate of SPEECH_RATES) {
      expect(speechRatePreference.parse(speechRatePreference.serialize(rate))).toBe(rate);
    }
    expect(speechRatePreference.serialize(1)).toBeNull();
  });

  it.each([null, "", "abc", "0", "0.5", "1.75", "3", "1.1", "NaN", "Infinity"])(
    "plays %j at normal speed",
    (saved) => {
      expect(speechRatePreference.parse(saved)).toBe(1);
    },
  );
});

describe("formatSpeechRate", () => {
  it("labels each speed as a multiplier", () => {
    expect(SPEECH_RATES.map(formatSpeechRate)).toEqual(["1×", "1.25×", "1.5×", "2×"]);
  });
});

it("cycles the inline speeds and wraps back to normal", () => {
  expect(([1, 1.25, 1.5, 2] as const).map(nextSpeechRate)).toEqual([1.25, 1.5, 2, 1]);
});
