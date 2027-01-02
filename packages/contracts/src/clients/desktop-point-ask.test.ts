import { describe, expect, it } from "vitest";
import { isPointAccelerator, LiveConsentSchema } from "./desktop-point-ask.js";

describe("isPointAccelerator", () => {
  it("takes a key with at least one modifier other than Shift", () => {
    for (const value of ["Control+Alt+Space", "Alt+Space", "Shift+Control+K", "Command+F5"])
      expect(isPointAccelerator(value)).toBe(true);
  });

  it("refuses bare keys, Shift alone, repeats and unknown keys", () => {
    for (const value of ["A", "Shift+A", "Control+Control+A", "Control+Esc", "Control+", 7])
      expect(isPointAccelerator(value)).toBe(false);
  });
});

describe("LiveConsentSchema", () => {
  const hash = "0123456789abcdef".repeat(4);
  const consent = (scope: unknown) => ({
    scope,
    version: "1",
    recipients: [{ key: hash, name: "Voice provider", allowed: false }],
  });

  it("accepts revision-scoped consent and bare hashes from older servers", () => {
    for (const scope of [`0.${hash}`, `12.${hash}`, hash])
      expect(LiveConsentSchema.parse(consent(scope)).scope).toBe(scope);
  });

  it("rejects missing or malformed consent", () => {
    for (const scope of [
      undefined,
      "",
      "invalid",
      `.${hash}`,
      `-1.${hash}`,
      `1x.${hash}`,
      `1${hash}`,
      `1.${hash.slice(1)}`,
      `1.${hash.toUpperCase()}`,
      `1.${hash}!`,
      `${"1".repeat(64)}.${hash}`,
    ])
      expect(LiveConsentSchema.safeParse(consent(scope)).success).toBe(false);
    expect(LiveConsentSchema.safeParse(null).success).toBe(false);
  });
});
