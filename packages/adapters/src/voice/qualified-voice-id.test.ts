import { describe, expect, it } from "vitest";
import { parseQualifiedVoiceId, qualifiedVoiceId } from "./qualified-voice-id.js";

describe("qualifiedVoiceId", () => {
  it("formats provider-qualified voice ids and normalizes provider case", () => {
    expect(qualifiedVoiceId("Fish-Audio", "abc123")).toBe("fish-audio::abc123");
  });

  it("rejects empty segments or separators inside provider id", () => {
    expect(() => qualifiedVoiceId("", "abc")).toThrow(/provider/);
    expect(() => qualifiedVoiceId("a::b", "abc")).toThrow(/provider/);
    expect(() => qualifiedVoiceId("elevenlabs", "  ")).toThrow(/Voice ID/);
  });
});

describe("parseQualifiedVoiceId", () => {
  it("parses qualified ids and keeps bare legacy ids unchanged", () => {
    expect(parseQualifiedVoiceId("fish-audio::abc123")).toEqual({
      provider: "fish-audio",
      voiceId: "abc123",
    });
    expect(parseQualifiedVoiceId("voice-with::colons::inside")).toEqual({
      provider: "voice-with",
      voiceId: "colons::inside",
    });
    expect(parseQualifiedVoiceId("Aoede")).toEqual({ voiceId: "Aoede" });
    expect(parseQualifiedVoiceId("::broken")).toEqual({ voiceId: "::broken" });
  });
});
