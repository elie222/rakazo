import { describe, expect, it } from "vitest";
import { phoneCallSettings } from "./call-request.js";

describe("phone call server settings", () => {
  it("defaults to disabled", () => {
    expect(phoneCallSettings()).toEqual({ phoneCallsEnabled: false });
  });

  it("reads the worker settings with explicit opt-in", () => {
    expect(phoneCallSettings({ PHONE_CALLS_ENABLED: "true" })).toEqual({
      phoneCallsEnabled: true,
    });
    for (const value of ["TRUE", "1", "false", ""]) {
      expect(phoneCallSettings({ PHONE_CALLS_ENABLED: value }).phoneCallsEnabled).toBe(false);
    }
  });
});
