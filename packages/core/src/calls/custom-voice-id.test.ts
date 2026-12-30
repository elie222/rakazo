import { describe, expect, it } from "vitest";
import {
  CUSTOM_VOICE_ID_MAX_LENGTH,
  normalizeCustomVoiceId,
  withSelectedCustomVoice,
} from "./custom-voice-id.js";

describe("custom voice ID helpers", () => {
  it("trims valid custom voice IDs and rejects empty, over-length, or control values", () => {
    expect(normalizeCustomVoiceId("  af_heart  ")).toBe("af_heart");
    expect(normalizeCustomVoiceId("   ")).toBeNull();
    expect(normalizeCustomVoiceId("a".repeat(CUSTOM_VOICE_ID_MAX_LENGTH + 1))).toBeNull();
    expect(normalizeCustomVoiceId(`bad${String.fromCharCode(0x0a)}id`)).toBeNull();
  });

  it("prepends a saved custom voice ID when missing from the provider catalog", () => {
    const catalog = [
      { id: "alloy", label: "Alloy" },
      { id: "nova", name: "Nova" },
    ];
    expect(withSelectedCustomVoice(catalog, "kokoro-af-sky")).toEqual([
      { id: "kokoro-af-sky", label: "kokoro-af-sky", custom: true },
      { id: "alloy", label: "Alloy", custom: false },
      { id: "nova", label: "Nova", custom: false },
    ]);
    expect(withSelectedCustomVoice(catalog, "alloy")).toEqual([
      { id: "alloy", label: "Alloy", custom: false },
      { id: "nova", label: "Nova", custom: false },
    ]);
    expect(withSelectedCustomVoice([], "my-voice")).toEqual([
      { id: "my-voice", label: "my-voice", custom: true },
    ]);
  });
});
