import { describe, expect, it } from "vitest";
import { buildUserBrowserCdpArgs, selectUserBrowserControlMode } from "./user-browser-cdp.js";

describe("user browser CDP helpers", () => {
  it("builds loopback-only args for a dedicated profile", () => {
    expect(
      buildUserBrowserCdpArgs({
        profileDir: "/Users/alice/.rakazo/chrome-profile",
        port: 9222,
      }),
    ).toEqual([
      "--user-data-dir=/Users/alice/.rakazo/chrome-profile",
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=9222",
      "--no-first-run",
      "--no-default-browser-check",
    ]);
  });

  it("rejects default Chrome profile paths and invalid ports", () => {
    expect(
      buildUserBrowserCdpArgs({
        profileDir: "/Users/alice/Library/Application Support/Google/Chrome",
        port: 9222,
      }),
    ).toBeNull();
    expect(
      buildUserBrowserCdpArgs({
        profileDir: "/home/alice/.config/google-chrome/",
        port: 9222,
      }),
    ).toBeNull();
    expect(
      buildUserBrowserCdpArgs({
        profileDir: "/Users/alice/.rakazo/chrome-profile",
        port: 80,
      }),
    ).toBeNull();
    expect(
      buildUserBrowserCdpArgs({
        profileDir: "   ",
        port: 9222,
      }),
    ).toBeNull();
  });

  it("prefers CDP only for web tasks when available", () => {
    expect(selectUserBrowserControlMode({ isWebTask: true, cdpAvailable: true })).toBe("cdp");
    expect(selectUserBrowserControlMode({ isWebTask: true, cdpAvailable: false })).toBe(
      "screen_control",
    );
    expect(selectUserBrowserControlMode({ isWebTask: false, cdpAvailable: true })).toBe(
      "screen_control",
    );
  });
});
