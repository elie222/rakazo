import { describe, expect, it } from "vitest";
import {
  DEFAULT_FONT_SIZE_PRESET,
  fontScaleForPreset,
  parseFontSizePreset,
  scaleFontSize,
} from "./font-scale.js";

describe("font scale tokens", () => {
  it("parses valid presets and safely falls back to medium", () => {
    expect(parseFontSizePreset(undefined)).toBe(DEFAULT_FONT_SIZE_PRESET);
    expect(parseFontSizePreset(" LARGE ")).toBe("large");
    expect(parseFontSizePreset("small")).toBe("small");
    expect(parseFontSizePreset("huge")).toBe("medium");
  });

  it("scales base pixel sizes monotonically and respects minimum readability floor", () => {
    expect(fontScaleForPreset("small")).toBeLessThan(fontScaleForPreset("medium"));
    expect(fontScaleForPreset("medium")).toBeLessThan(fontScaleForPreset("large"));
    expect(scaleFontSize(16, "medium")).toBe(16);
    expect(scaleFontSize(16, "small")).toBe(14.4);
    expect(scaleFontSize(16, "large")).toBe(18.4);
    expect(scaleFontSize(8, "small")).toBe(10);
  });
});
