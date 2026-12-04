import { describe, expect, it } from "vitest";
import { formatSpeechRate, SPEECH_RATES, speechRatePreference } from "./speech-rate.js";

describe("speechRatePreference", () => {
  it("reads back every speed it saves, and saves the normal speed as nothing", () => {
    for (const rate of SPEECH_RATES) {
      expect(speechRatePreference.parse(speechRatePreference.serialize(rate))).toBe(rate);
    }
    expect(speechRatePreference.serialize(1)).toBeNull();
  });

  it.each([null, "", "abc", "0", "3", "1.1", "NaN", "Infinity"])(
    "plays %j at normal speed",
    (saved) => {
      expect(speechRatePreference.parse(saved)).toBe(1);
    },
  );
});

describe("formatSpeechRate", () => {
  it("labels each speed as a multiplier", () => {
    expect(SPEECH_RATES.map(formatSpeechRate)).toEqual([
      "0.5x",
      "0.75x",
      "1x",
      "1.25x",
      "1.5x",
      "1.75x",
      "2x",
    ]);
  });
});
