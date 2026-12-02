// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampRailWidth,
  RAIL_DEFAULT_WIDTH,
  RAIL_MIN_WIDTH,
  railShown,
  readRailShown,
  readRailWidth,
} from "./thumbnail-rail";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("clampRailWidth", () => {
  it("keeps the column between its narrowest and two fifths of the viewer", () => {
    expect(clampRailWidth(40, 1000)).toBe(RAIL_MIN_WIDTH);
    expect(clampRailWidth(250, 1000)).toBe(250);
    expect(clampRailWidth(900, 1000)).toBe(400);
  });

  it("never goes below its narrowest, even in a viewer too narrow for two fifths", () => {
    expect(clampRailWidth(300, 200)).toBe(RAIL_MIN_WIDTH);
  });
});

describe("railShown", () => {
  it("opens a deck with thumbnails and a Word file or a PDF without, when there is room", () => {
    expect(railShown("slide", 800, null)).toBe(true);
    expect(railShown("page", 800, null)).toBe(false);
  });

  it("follows the reader's last choice when there is room", () => {
    expect(railShown("slide", 800, false)).toBe(false);
    expect(railShown("page", 800, true)).toBe(true);
  });

  it("opens a narrow viewer without thumbnails whatever was chosen", () => {
    expect(railShown("slide", 500, true)).toBe(false);
    expect(railShown("page", 639, true)).toBe(false);
  });
});

describe("what the browser remembers", () => {
  it("reads the saved width and choice", () => {
    localStorage.setItem("rakazo:office-thumbnails-width", "220");
    localStorage.setItem("rakazo:office-thumbnails-shown:page", "true");

    expect(readRailWidth()).toBe(220);
    expect(readRailShown("page")).toBe(true);
    expect(readRailShown("slide")).toBeNull();
  });

  it("falls back to the defaults when nothing usable is saved or storage is off", () => {
    localStorage.setItem("rakazo:office-thumbnails-width", "12");
    expect(readRailWidth()).toBe(RAIL_DEFAULT_WIDTH);

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readRailWidth()).toBe(RAIL_DEFAULT_WIDTH);
    expect(readRailShown("slide")).toBeNull();
  });
});
