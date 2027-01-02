import { describe, expect, it, vi } from "vitest";
import type { CoveredWindow, PointBackend } from "./point-backend.js";
import { capturePointRegion, cropRect, regionVerdict } from "./point-capture.js";
import type { PointDisplay, Rect } from "./point-geometry.js";
import {
  COMPOSER_SIZE,
  cardNow,
  cardOf,
  composerBounds,
  displayLayout,
  frameOf,
  inside,
  overlayInPlace,
  overlayToGlobal,
  PANEL_SIZE,
  PROMPT_BAR_SIZE,
  placeBeneath,
  placeTopCentre,
  sameFrame,
  surfaceOrigin,
} from "./point-geometry.js";

const laptop: PointDisplay = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
  workArea: { x: 0, y: 38, width: 1512, height: 944 },
  scaleFactor: 2,
};
const left: PointDisplay = {
  id: 2,
  bounds: { x: -1920, y: -200, width: 1920, height: 1080 },
  workArea: { x: -1920, y: -200, width: 1920, height: 1040 },
  scaleFactor: 1,
};
const composer = { width: 315, height: 54 };
const box = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

describe("mapping a Wayland window's accessibility coordinates", () => {
  const frame = box(960, 40, 900, 700);
  it.each([
    ["a client-side header", box(0, 0, 900, 670), { x: 960, y: 70 }],
    ["a shadow margin offset", box(26, 23, 900, 700), { x: 934, y: 17 }],
    ["a shadow margin in the size", box(0, 0, 952, 752), { x: 934, y: 14 }],
    ["nothing reported", null, { x: 960, y: 40 }],
    ["an empty surface", box(0, 0, 0, 0), { x: 960, y: 40 }],
  ])("finds the surface origin with %s", (_name, surface, origin) => {
    expect(surfaceOrigin(frame, surface)).toEqual(origin);
  });
});

describe("placing the composer", () => {
  const whole = box(-14, 30, 1540, 960);
  it.each([
    ["beneath the target", box(100, 200, 80, 20), composer, laptop, { x: 100, y: 231 }],
    ["above it near the bottom edge", box(100, 950, 80, 20), composer, laptop, { x: 100, y: 885 }],
    ["inside a negative origin", box(-1910, -190, 4000, 20), composer, left, { x: -1908, y: -159 }],
    ["left of the right edge", box(-20, 100, 10, 10), composer, left, { x: -327, y: 121 }],
    ["inside a target too tall", box(600, 60, 900, 880), composer, laptop, { x: 600, y: 875 }],
    ["inside a whole-screen target", whole, composer, laptop, { x: 12, y: 916 }],
    ["inside it as a panel", whole, PANEL_SIZE, laptop, { x: 12, y: 578 }],
  ])("opens %s", (_name, target, size, display, at) => {
    expect(placeBeneath(target, size, display.workArea)).toEqual(at);
  });

  it("opens the bare prompt bar at the top centre of the work area", () => {
    expect(placeTopCentre({ width: 560, height: 54 }, laptop.workArea)).toEqual({ x: 476, y: 50 });
  });

  it("maps overlay points into global space and refuses points off the display", () => {
    expect(overlayToGlobal(left, { x: 10, y: 10 })).toEqual({ x: -1910, y: -190 });
    expect(overlayToGlobal(left, { x: 1920, y: 10 })).toBeNull();
    expect(overlayToGlobal(left, { x: Number.NaN, y: 10 })).toBeNull();
  });
});

describe("keeping a point window where it was placed on Wayland", () => {
  const inset = 40;
  const area = cardOf(box(0, 0, 1536, 864), inset);
  const entry = box(822, 219, 400, 28);
  const reported = (card: Rect) => ({ ...frameOf(card, inset), x: 0, y: 0 });
  it.each([
    ["the composer under the entry", placeBeneath(entry, COMPOSER_SIZE, area), COMPOSER_SIZE, 782],
    ["the bare prompt bar", placeTopCentre(PROMPT_BAR_SIZE, area), PROMPT_BAR_SIZE, 448],
  ])("leaves %s", (_name, at, size, x) => {
    const placed = { ...at, ...size };
    const current = cardNow(reported(placed), placed, true, inset);
    expect(frameOf(composerBounds(current, size.height, false, inside(area)), inset)).toEqual({
      x,
      y: at.y - inset,
      width: size.width + 80,
      height: 128,
    });
  });

  it("brings a re-picked panel back where it was, and follows a moved one elsewhere", () => {
    const placed = { ...placeBeneath(entry, PANEL_SIZE, area), ...PANEL_SIZE };
    expect(frameOf(cardNow(reported(placed), placed, true, inset), inset)).toEqual(
      box(782, 218, 705, 472),
    );
    const moved = box(100, 80, 705, 472);
    expect(frameOf(cardNow(moved, placed, false, inset), inset)).toEqual(moved);
  });
});

describe("display changes during a session", () => {
  const before = displayLayout([laptop, left]);
  it.each([
    ["another order", [left, laptop], true],
    ["another work area", [{ ...laptop, workArea: laptop.bounds }, left], true],
    ["another scale", [{ ...left, scaleFactor: 1.67 }, laptop], false],
    ["a moved display", [laptop, { ...left, bounds: { ...left.bounds, x: 1512 } }], false],
    ["a missing display", [laptop], false],
  ])("compares layouts with %s", (_name, displays, same) => {
    expect(displayLayout(displays) === before).toBe(same);
  });

  it("accepts a compositor rounding a fractional-scale overlay by a pixel, not a moved one", () => {
    const bounds = box(1533, 0, 1533, 862);
    expect(sameFrame({ ...bounds, width: 1532 }, bounds, 2)).toBe(true);
    expect(sameFrame({ ...bounds, x: 0 }, bounds, 2)).toBe(false);
    expect(sameFrame({ ...bounds, width: 1532 }, bounds, 0)).toBe(false);
  });

  it("accepts an overlay the compositor placed on a second display though Electron reports the origin", () => {
    const second = box(1536, 0, 1536, 864);
    const reported = box(0, 0, 1536, 864);
    expect(overlayInPlace(reported, second, true)).toBe(true);
    expect(overlayInPlace(reported, second, false)).toBe(false);
    expect(overlayInPlace(box(0, 0, 1200, 864), second, true)).toBe(false);
    expect(overlayInPlace(reported, second, null)).toBe(false);
    expect(overlayInPlace(second, second, null)).toBe(true);
  });

  it("tolerates DPI rounding without a placer but rejects a mismatched overlay", () => {
    const bounds = box(-3413, 0, 3413, 960);
    expect(overlayInPlace({ ...bounds, width: 3414 }, bounds, null)).toBe(true);
    expect(overlayInPlace({ ...bounds, height: 959 }, bounds, null)).toBe(true);
    expect(overlayInPlace({ ...bounds, x: bounds.x + 100 }, bounds, null)).toBe(false);
    expect(overlayInPlace({ ...bounds, y: 100 }, bounds, null)).toBe(false);
    expect(overlayInPlace({ ...bounds, width: 3513 }, bounds, null)).toBe(false);
    expect(overlayInPlace({ ...bounds, height: 860 }, bounds, null)).toBe(false);
  });
});

describe("regions", () => {
  const fractional = { ...laptop, bounds: box(0, 0, 1536, 864) };
  it.each([
    ["device pixels", laptop, box(100, 50, 200, 100), [3024, 1964], box(200, 100, 400, 200)],
    ["a clipped rect", left, box(-1920, -200, 3000, 100), [1920, 1080], box(0, 0, 1920, 100)],
    ["scale 1.6667", fractional, box(300, 50, 200, 100), [2560, 1440], box(500, 83, 334, 167)],
    ["its edge", fractional, box(1400, 800, 300, 300), [2560, 1440], box(2333, 1333, 227, 107)],
  ])("crops whole pixels of the capture in %s", (_name, display, rect, [width, height], crop) => {
    expect(cropRect(display, rect, { width: width!, height: height! })).toEqual(crop);
  });

  const image = {
    isEmpty: () => false,
    getSize: () => ({ width: laptop.bounds.width * 2, height: laptop.bounds.height * 2 }),
    crop: () => ({
      isEmpty: () => false,
      getSize: () => ({ width: 100, height: 100 }),
      toDataURL: () => "data:image/png;base64,AA==",
    }),
  } as unknown as Electron.NativeImage;
  function region(
    covered: Partial<CoveredWindow>,
    hit: PointBackend["hit"],
    controller = new AbortController(),
    more: { windowKey?: string; own?: Rect[]; thumbnail?: Electron.NativeImage } = {},
  ) {
    const capture = vi.fn(async () => [
      { display_id: String(laptop.id), thumbnail: more.thumbnail ?? image },
    ]);
    const mail = { pid: 3, app: "Mail", appId: "mail", title: "", frame: laptop.bounds };
    const result = capturePointRegion({
      signal: controller.signal,
      display: laptop,
      rect: box(20, 50, 50, 50),
      ownPids: new Set(),
      backend: { windowsIn: async () => [{ ...mail, ...covered }], hit, stop() {} },
      hidden: (shoot) => shoot(),
      windowKey: more.windowKey,
      own: () => more.own ?? [],
      capture,
      screenAccess: () => "granted",
    });
    return { result, capture };
  }

  it.each([
    ["private", { appId: "keepass" }],
    ["protected", { protected: true }],
  ] as const)(
    "refuses a %s window before reading its text or taking a screenshot",
    async (reason, covered) => {
      const hit = vi.fn();
      const { result, capture } = region(covered, hit);
      expect(await result).toEqual({ ok: false, reason });
      expect(hit).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
    },
  );

  it("does not take a screenshot if cancelled during the checks", async () => {
    const controller = new AbortController();
    const { result, capture } = region(
      {},
      async () => {
        controller.abort();
        return {
          status: "ok",
          window: { pid: 3, appId: "mail", app: "Mail", frame: laptop.bounds },
          chain: [{ role: "Text", value: "Message", frame: box(20, 50, 50, 50) }],
        };
      },
      controller,
    );
    expect((await result).ok).toBe(false);
    expect(capture).not.toHaveBeenCalled();
  });

  it.each([undefined, "3:mail"])(
    "refuses a region before capture when accessibility is denied (window %s)",
    async (windowKey) => {
      const hit = vi.fn(async () => ({ status: "denied" as const }));
      const { result, capture } = region({}, hit, undefined, { windowKey });
      expect(await result).toEqual({ ok: false, reason: "denied" });
      expect(capture).not.toHaveBeenCalled();
    },
  );

  const text = async () => ({
    status: "ok" as const,
    window: { pid: 3, appId: "mail", app: "Mail", title: "", frame: laptop.bounds },
    chain: [{ role: "Text", value: "Message", frame: box(20, 50, 50, 50) }],
  });
  const crop = vi.fn();
  it.each([
    ["shows another window than the one clicked", { windowKey: "9:notes" }],
    [
      "comes back larger than a screen may be",
      {
        thumbnail: {
          ...image,
          getSize: () => ({ width: laptop.bounds.width * 8, height: laptop.bounds.height * 8 }),
          crop,
        } as unknown as Electron.NativeImage,
      },
    ],
  ])("refuses a region that %s", async (_name, more) => {
    expect(await region({}, text, undefined, { windowKey: "3:mail" }).result).toMatchObject({
      ok: true,
    });
    expect(await region({}, text, undefined, more).result).toEqual({
      ok: false,
      reason: "uncertain",
    });
    expect(crop).not.toHaveBeenCalled();
  });

  it("does not name the app under a region that one of Rakazo's own windows overlaps", async () => {
    const more = { own: [box(60, 90, 400, 300)] };
    expect(await region({}, text, undefined, more).result).toMatchObject({
      app: null,
      mixed: true,
    });
  });

  it("refuses a region with unknown or missing coverage", () => {
    expect(regionVerdict([])).toEqual({ ok: false, reason: "uncertain" });
    expect(regionVerdict(null)).toEqual({ ok: false, reason: "unsupported" });
  });
});
