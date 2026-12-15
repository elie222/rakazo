import { describe, expect, it } from "vitest";
import { closesApp, pointWindows } from "./app-lifetime.js";

const window = (destroyed = false) => ({ isDestroyed: () => destroyed });
const linux = { platform: "linux" as const, liveProbeWindows: 0, quitting: false };

describe("closesApp", () => {
  it("quits when the last app window closes, whatever point and ask windows stay open", () => {
    const main = window();
    const overlay = window();
    const panel = window();
    pointWindows.add(overlay);
    pointWindows.add(panel);
    expect(closesApp(main, [main, overlay, panel], linux)).toBe(true);
    expect(closesApp(main, [main, window(true)], linux)).toBe(true);
  });

  it("never quits because a point and ask window closed", () => {
    const panel = window();
    pointWindows.add(panel);
    expect(closesApp(panel, [panel], linux)).toBe(false);
  });

  it("keeps running while another app window, a probe, or macOS keeps it", () => {
    const main = window();
    expect(closesApp(main, [main, window()], linux)).toBe(false);
    expect(closesApp(main, [main], { ...linux, liveProbeWindows: 1 })).toBe(false);
    expect(closesApp(main, [main], { ...linux, platform: "darwin" })).toBe(false);
    expect(closesApp(main, [main], { ...linux, quitting: true })).toBe(false);
  });
});
