import { describe, expect, it } from "vitest";
import { resolvePhoneTarget } from "./phone-app-usage.js";
import { NO_GRANTED_PHONE } from "./phone-app-usage.prompt.js";

describe("resolvePhoneTarget", () => {
  const pixel = { id: "phone-1", name: "Pixel 9" };
  const tablet = { id: "phone-2", name: "Galaxy Tab" };

  it("needs a granted phone", () => {
    expect(resolvePhoneTarget([], undefined)).toEqual({
      error: NO_GRANTED_PHONE,
    });
  });

  it("uses the only granted phone when none is named", () => {
    expect(resolvePhoneTarget([pixel], undefined)).toEqual({
      deviceId: pixel.id,
    });
  });

  it("matches a named phone by id or name, ignoring case", () => {
    expect(resolvePhoneTarget([pixel, tablet], "pixel 9")).toEqual({ deviceId: pixel.id });
    expect(resolvePhoneTarget([pixel, tablet], tablet.id)).toEqual({ deviceId: tablet.id });
  });

  it("asks which phone instead of guessing", () => {
    for (const requested of [undefined, "laptop"]) {
      const resolved = resolvePhoneTarget([pixel, tablet], requested);
      expect(resolved).not.toHaveProperty("deviceId");
      expect(JSON.stringify(resolved)).toContain(pixel.id);
    }
  });
});
