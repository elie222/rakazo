import { describe, expect, it } from "vitest";
import { CALL_VIEW_MODES, callFillIntensity, parseCallViewMode } from "./call-view-mode.js";

describe("call view mode helpers", () => {
  it("normalizes call view mode and defaults to compact", () => {
    expect(CALL_VIEW_MODES).toEqual(["compact", "fullscreen"]);
    expect(parseCallViewMode("fullscreen")).toBe("fullscreen");
    expect(parseCallViewMode("compact")).toBe("compact");
    expect(parseCallViewMode("pip")).toBe("compact");
    expect(parseCallViewMode(undefined)).toBe("compact");
  });

  it("scales ambient fill intensity and respects reduced motion", () => {
    expect(callFillIntensity({ speaking: true, listening: false })).toBe(1);
    expect(callFillIntensity({ speaking: false, listening: true })).toBe(0.55);
    expect(callFillIntensity({ speaking: false, listening: false })).toBe(0.25);
    expect(callFillIntensity({ speaking: true, listening: true, reducedMotion: true })).toBe(0);
  });
});
