import { describe, expect, it } from "vitest";
import { edgeFor, notchFrom, pickDisplayId, topCenter } from "./notch-geometry.js";

// A notched built-in screen and an external one, as the probe prints them.
const output = JSON.stringify([
  { x: 0, y: 0, w: 1512, h: 982, top: 32, l: 663.5, r: 663.5 },
  { x: 1512, y: 0, w: 2560, h: 1440, top: 0, l: 0, r: 0 },
]);
const builtIn = { x: 0, y: 0, width: 1512, height: 982 };
const external = { x: 1512, y: 0, width: 2560, height: 1440 };

describe("notch geometry", () => {
  it("reads the notch of the built-in display as the width between its two side areas", () => {
    expect(notchFrom(output, builtIn)).toEqual({ width: 185, height: 32 });
  });

  it.each([
    ["an external display", output, external],
    ["an unknown display", output, { x: 99, y: 0, width: 10, height: 10 }],
    ["output that is not JSON", "execution error", builtIn],
    ["JSON that is not a list", "{}", builtIn],
  ])("reads no notch for %s", (_name, text, bounds) => {
    expect(notchFrom(text, bounds)).toBeNull();
  });

  it("tells apart two screens of the same size stacked one above the other", () => {
    // AppKit puts the screen above the notched one at y 982; Electron at y -982.
    const stacked = JSON.stringify([
      { x: 0, y: 0, w: 1512, h: 982, top: 32, l: 663.5, r: 663.5 },
      { x: 0, y: 982, w: 1512, h: 982, top: 0, l: 0, r: 0 },
    ]);
    expect(notchFrom(stacked, builtIn)).toEqual({ width: 185, height: 32 });
    expect(notchFrom(stacked, { ...builtIn, y: -982 })).toBeNull();
  });

  it("hangs from a notch on a Mac, a plain edge without one, and the taskbar side on Windows", () => {
    expect(edgeFor("darwin", output, builtIn)).toEqual({
      kind: "notch",
      notch: { width: 185, height: 32 },
    });
    expect(edgeFor("darwin", output, external)).toEqual({ kind: "plain" });
    expect(edgeFor("darwin", "", builtIn)).toEqual({ kind: "plain" });
    expect(edgeFor("win32", output, builtIn)).toEqual({ kind: "windows" });
    expect(edgeFor("linux", output, builtIn)).toEqual({ kind: "plain" });
  });

  it("picks the app window's display, else the last, else the primary", () => {
    expect(pickDisplayId(2, 3, [1, 2, 3], 1)).toBe(2);
    expect(pickDisplayId(null, 3, [1, 2, 3], 1)).toBe(3);
    expect(pickDisplayId(9, 3, [1, 2, 3], 1)).toBe(3);
    expect(pickDisplayId(null, 9, [1, 2, 3], 1)).toBe(1);
  });

  it("centers the window at the top of its display, wherever the display sits", () => {
    expect(topCenter(external, { width: 320, height: 260 })).toEqual({
      x: 1512 + 1120,
      y: 0,
      width: 320,
      height: 260,
    });
  });
});
