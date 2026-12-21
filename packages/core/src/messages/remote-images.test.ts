import { describe, expect, it } from "vitest";
import { normalizeRemoteImagesPreference } from "./remote-images.js";

describe("normalizeRemoteImagesPreference", () => {
  it("defaults to on and keeps invalid saved values off", () => {
    expect(normalizeRemoteImagesPreference("on")).toBe("on");
    expect(normalizeRemoteImagesPreference(" ON ")).toBe("on");
    expect(normalizeRemoteImagesPreference("off")).toBe("off");
    expect(normalizeRemoteImagesPreference(null)).toBe("on");
    expect(normalizeRemoteImagesPreference(undefined)).toBe("on");
    expect(normalizeRemoteImagesPreference("nonsense")).toBe("off");
  });
});
