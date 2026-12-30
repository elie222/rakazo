import { describe, expect, it } from "vitest";
import { PUSH_SOUND_MODES, parsePushSoundMode, shouldPlayPushSound } from "./push-sound-policy.js";

describe("push sound policy helpers", () => {
  it("normalizes modes and defaults to off", () => {
    expect(PUSH_SOUND_MODES).toEqual(["off", "attention", "all"]);
    expect(parsePushSoundMode("attention")).toBe("attention");
    expect(parsePushSoundMode("all")).toBe("all");
    expect(parsePushSoundMode("unknown")).toBe("off");
    expect(parsePushSoundMode(undefined)).toBe("off");
  });

  it("evaluates sound playback for off, attention-only, and all modes", () => {
    expect(shouldPlayPushSound({ mode: "off", kind: "help" })).toBe(false);
    expect(shouldPlayPushSound({ mode: "attention", kind: "help" })).toBe(true);
    expect(shouldPlayPushSound({ mode: "attention", kind: "takeover" })).toBe(true);
    expect(shouldPlayPushSound({ mode: "attention", kind: "failure" })).toBe(true);
    expect(shouldPlayPushSound({ mode: "attention", kind: "reply" })).toBe(false);
    expect(shouldPlayPushSound({ mode: "all", kind: "reply" })).toBe(true);
  });
});
