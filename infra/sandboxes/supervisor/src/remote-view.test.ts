import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeView,
  createRemoteView,
  MAX_COVERED_SHARE,
  MIN_FIT_SHARE,
} from "../../computer/remote-view.js";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-image-files.js";

const portrait = { width: 390, height: 844 };
const desktop = { width: 1280, height: 800 };

/** A fake noVNC target: the wrapper and canvas noVNC adds, inside a stage the test can resize. */
function viewFixture(options: { canvas?: { width: number; height: number } } = {}) {
  const box = { left: 0, top: 0, ...portrait };
  const stageListeners = new Map<string, () => void>();
  const stage = {
    getBoundingClientRect: () => ({ ...box }),
    addEventListener: (type: string, listener: () => void) => stageListeners.set(type, listener),
    removeEventListener: (type: string) => stageListeners.delete(type),
  };
  const wrapper = { style: { overflow: "auto" } };
  const canvas = { ...(options.canvas ?? desktop), parentElement: wrapper };
  const style: Record<string, string> = {
    position: "",
    left: "",
    top: "",
    width: "100%",
    height: "100%",
    transform: "",
  };
  const screen = { style, querySelector: () => canvas };
  const listeners = new Map<string, () => void>();
  const rescales: {
    width: string | undefined;
    height: string | undefined;
    transform: string | undefined;
  }[] = [];
  const rfb = {
    get scaleViewport() {
      return true;
    },
    set scaleViewport(_value: boolean) {
      rescales.push({ width: style.width, height: style.height, transform: style.transform });
    },
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  const onChange = vi.fn();
  const onKeyboardClosed = vi.fn();
  const view = createRemoteView({ stage, screen, rfb, onChange, onKeyboardClosed });
  const resize = (width: number, height: number) => {
    box.width = width;
    box.height = height;
    view.refresh();
  };
  const center = () => view.toDesktop(box.left + box.width / 2, box.top + box.height / 2);
  return {
    box,
    canvas,
    center,
    listeners,
    onChange,
    onKeyboardClosed,
    rescales,
    resize,
    stageListeners,
    style,
    view,
    wrapper,
  };
}

function stubObserver(name: "ResizeObserver" | "MutationObserver") {
  const instances: { callback: () => void; observed: unknown[]; disconnect: () => void }[] = [];
  vi.stubGlobal(
    name,
    class {
      observed: unknown[] = [];
      callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
        instances.push(this);
      }
      observe(target: unknown) {
        this.observed.push(target);
      }
      disconnect() {
        this.observed = [];
      }
    },
  );
  return instances;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("computeView", () => {
  it("fits a 1280x800 desktop on a portrait phone", () => {
    const v = computeView({ stage: portrait, desktop, scale: 0, centerX: 640, centerY: 400 });
    expect(v.fit).toBeCloseTo(390 / 1280);
    expect(v).toMatchObject({ width: 390, x: 0 });
    expect(v.y).toBeCloseTo((844 - 243.75) / 2);
  });

  it("caps zoom at 2 CSS px per desktop px", () => {
    const v = computeView({ stage: portrait, desktop, scale: 9, centerX: 640, centerY: 400 });
    expect(v.scale).toBe(2);
  });

  it("keeps fit as the only scale when the desktop fits above 2x", () => {
    const stage = { width: 3840, height: 2160 };
    const small = { width: 640, height: 480 };
    const v = computeView({ stage, desktop: small, scale: 9, centerX: 320, centerY: 240 });
    expect(v.scale).toBe(v.fit);
    expect(v.fit).toBeCloseTo(4.5);
  });

  it("never lets a zoomed axis leave the stage", () => {
    const start = computeView({ stage: portrait, desktop, scale: 2, centerX: 0, centerY: 0 });
    expect(start).toMatchObject({ x: 0, y: 0 });
    const end = computeView({ stage: portrait, desktop, scale: 2, centerX: 1280, centerY: 800 });
    expect(end).toMatchObject({ x: 390 - 2560, y: 844 - 1600 });
  });

  it("lets a view the person moved pass the stage edge, keeping 64 px of desktop on it", () => {
    const start = computeView({
      stage: portrait,
      desktop,
      scale: 2,
      centerX: -5000,
      centerY: -5000,
      free: true,
    });
    expect(start).toMatchObject({ x: 390 - 64, y: 844 - 64 });
    const end = computeView({
      stage: portrait,
      desktop,
      scale: 2,
      centerX: 5000,
      centerY: 5000,
      free: true,
    });
    expect(end).toMatchObject({ x: 64 - 2560, y: 64 - 1600 });
  });

  it("keeps the 64 px above floating controls", () => {
    const v = computeView({
      stage: portrait,
      desktop,
      scale: 2,
      centerX: 640,
      centerY: -5000,
      coveredBottom: 200,
      free: true,
    });
    expect(v.y).toBe(844 - 200 - 64);
  });

  it("shrinks below fit by a share of fit, never under the floor", () => {
    const v = computeView({
      stage: portrait,
      desktop,
      scale: 0,
      fitShare: 0.6,
      centerX: 640,
      centerY: 400,
    });
    expect(v.scale).toBeCloseTo(v.fit * 0.6);
    expect(v.width).toBeCloseTo(390 * 0.6);
    expect(v.x).toBeCloseTo((390 - 390 * 0.6) / 2);
    const floor = computeView({
      stage: portrait,
      desktop,
      scale: 0,
      fitShare: 0.01,
      centerX: 640,
      centerY: 400,
    });
    expect(MIN_FIT_SHARE).toBe(0.5);
    expect(floor.scale).toBeCloseTo(floor.fit * MIN_FIT_SHARE);
  });
});

describe("pinching below fit", () => {
  const pinch = { belowFit: true };

  /** The unclamped desktop point under a client point, which may be off the desktop. */
  function desktopUnder(view: ReturnType<typeof viewFixture>["view"], x: number, y: number) {
    const placed = view.placement();
    return { x: (x - placed.x) / placed.scale, y: (y - placed.y) / placed.scale };
  }

  it("keeps the point under the fingers across fit, both ways, with no jump to the middle", () => {
    const { view } = viewFixture();
    const fit = view.placement().fit;
    const before = desktopUnder(view, 300, 400);
    view.zoomAt(0.6, 300, 400, pinch);
    expect(view.placement().scale).toBeCloseTo(fit * 0.6);
    expect(desktopUnder(view, 300, 400).x).toBeCloseTo(before.x);
    expect(desktopUnder(view, 300, 400).y).toBeCloseTo(before.y);
    // Not recentred: the middle would put the desktop's left edge at 78 px.
    expect(view.placement().x).not.toBeCloseTo((390 - 390 * 0.6) / 2);
    // Out past fit in one step, then back below it in one step.
    view.zoomAt(2, 300, 400, pinch);
    expect(view.placement().scale).toBeCloseTo(fit * 1.2);
    expect(desktopUnder(view, 300, 400).x).toBeCloseTo(before.x);
    expect(desktopUnder(view, 300, 400).y).toBeCloseTo(before.y);
    view.zoomAt(0.5, 300, 400, pinch);
    expect(view.placement().scale).toBeCloseTo(fit * 0.6);
    expect(desktopUnder(view, 300, 400).x).toBeCloseTo(before.x);
    expect(desktopUnder(view, 300, 400).y).toBeCloseTo(before.y);
    expect(view.isZoomed()).toBe(true);
    expect(view.isMoved()).toBe(true);
  });

  it("goes through fit in small steps without snapping", () => {
    const { view } = viewFixture();
    view.zoomAt(1.5, 300, 400, pinch);
    const before = desktopUnder(view, 300, 400);
    for (const factor of [0.9, 0.9, 0.9, 0.9, 0.9, 1.1, 1.1, 1.1, 1.1]) {
      view.zoomAt(factor, 300, 400, pinch);
      expect(desktopUnder(view, 300, 400).x).toBeCloseTo(before.x);
      expect(desktopUnder(view, 300, 400).y).toBeCloseTo(before.y);
    }
  });

  it("stops at half of fit", () => {
    const { view } = viewFixture();
    view.zoomAt(0.01, 195, 422, pinch);
    const floor = view.placement();
    expect(floor.scale).toBeCloseTo(floor.fit * MIN_FIT_SHARE);
    view.zoomAt(0.5, 100, 100, pinch);
    expect(view.placement()).toEqual(floor);
    expect(view.isZoomed()).toBe(true);
  });

  it("keeps its share of fit when the stage changes height", () => {
    const { resize, view } = viewFixture();
    resize(844, 390);
    view.zoomAt(0.6, 422, 195, pinch);
    expect(view.placement().scale).toBeCloseTo(view.placement().fit * 0.6);
    resize(844, 250);
    expect(view.placement().fit).toBeCloseTo(250 / 800);
    expect(view.placement().scale).toBeCloseTo((250 / 800) * 0.6);
    resize(844, 390);
    expect(view.placement().scale).toBeCloseTo((390 / 800) * 0.6);
    view.setCoveredBottom(200);
    expect(view.placement().scale).toBeCloseTo((390 / 800) * 0.6);
  });

  it("returns to fit and centres when the phone rotates", () => {
    const { resize, view } = viewFixture();
    view.zoomAt(0.6, 300, 400, pinch);
    view.panBy(30, 40);
    resize(844, 390);
    const { x, y, width, height, scale, fit } = view.placement();
    expect(scale).toBeCloseTo(fit);
    expect(x).toBeCloseTo((844 - width) / 2);
    expect(y).toBeCloseTo((390 - height) / 2);
    expect(view.isZoomed()).toBe(false);
    expect(view.isMoved()).toBe(false);
  });

  it("leaves the zoom buttons stopping at fit, centred", () => {
    const { view } = viewFixture();
    const fitted = view.placement();
    view.zoomAt(1.5, 300, 400);
    view.zoomAt(1 / 1.5, 300, 400);
    expect(view.placement().x).toBeCloseTo(fitted.x);
    expect(view.placement().y).toBeCloseTo(fitted.y);
    expect(view.isMoved()).toBe(false);
    view.zoomAtCenter(1 / 1.5);
    expect(view.placement()).toEqual(fitted);
    // A button never zooms a view below fit out further, nor back up to fit.
    view.zoomAt(0.6, 300, 400, pinch);
    const below = view.placement();
    view.zoomAtCenter(1 / 1.5);
    expect(view.placement()).toEqual(below);
  });

  it("zooms in from below fit with the zoom button, around the same point", () => {
    const { center, view } = viewFixture();
    view.zoomAt(0.5, 195, 422, pinch);
    const fit = view.placement().fit;
    const before = center();
    view.zoomAtCenter(1.5);
    expect(view.placement().scale).toBeCloseTo(fit * 0.75);
    expect(center().x).toBeCloseTo(before.x);
    expect(center().y).toBeCloseTo(before.y);
    view.zoomAtCenter(1.5);
    expect(view.placement().scale).toBeCloseTo(fit * 1.125);
    expect(center().x).toBeCloseTo(before.x);
    expect(view.isZoomed()).toBe(true);
  });

  it("fit returns to exact fit, centred", () => {
    const { view } = viewFixture();
    const fitted = view.placement();
    view.zoomAt(0.6, 300, 400, pinch);
    view.panBy(-50, 120);
    view.fit();
    expect(view.placement()).toEqual(fitted);
    expect(view.isZoomed()).toBe(false);
    expect(view.isMoved()).toBe(false);
    expect(view.snapshot()).toMatchObject({ scale: 0, free: false });
  });

  it("keeps the point under the fingers when a pinch lands back on fit", () => {
    const { view } = viewFixture();
    const fitted = view.placement();
    view.zoomAt(1.5, 300, 400, pinch);
    const before = desktopUnder(view, 100, 300);
    // The fingers come back to the spread they started at, so the factors multiply back to fit.
    view.zoomAt(1 / 1.5, 100, 300, pinch);
    const landed = view.placement();
    expect(landed.scale).toBeCloseTo(fitted.fit);
    expect(desktopUnder(view, 100, 300).x).toBeCloseTo(before.x);
    expect(desktopUnder(view, 100, 300).y).toBeCloseTo(before.y);
    // Not recentred: at rest it would sit where it started.
    expect(landed.y).not.toBeCloseTo(fitted.y);
    expect(view.isMoved()).toBe(true);
    expect(view.isZoomed()).toBe(false);
  });

  it("is saved as the fit a reload brings it back to", () => {
    const first = viewFixture();
    const fitted = first.view.placement();
    first.view.zoomAt(0.6, 300, 400, pinch);
    first.view.panBy(20, -30);
    // The app keeps only a scale, which cannot say which stage's fit it was under.
    expect(first.view.snapshot()).toEqual({ scale: 0, centerX: 640, centerY: 400, free: false });
    const second = viewFixture();
    second.view.restore(first.view.snapshot());
    expect(second.view.placement()).toEqual(fitted);
    expect(second.view.isZoomed()).toBe(false);
    expect(second.view.isMoved()).toBe(false);
  });

  it("brings a saved scale under this stage's fit back as fit, centred", () => {
    // A zoom-in saved on the phone upright, and the page reloaded on its side, where fit is larger.
    const upright = viewFixture();
    upright.view.zoomAtCenter(1.25);
    const saved = upright.view.snapshot();
    expect(saved.scale).toBeGreaterThan(upright.view.placement().fit);
    expect(saved.free).toBe(true);
    const onItsSide = viewFixture();
    onItsSide.resize(844, 390);
    const fitted = onItsSide.view.placement();
    expect(saved.scale).toBeLessThan(fitted.fit);
    onItsSide.view.restore({ ...saved, centerX: 100, centerY: 100 });
    expect(onItsSide.view.placement()).toEqual(fitted);
    expect(onItsSide.view.isZoomed()).toBe(false);
    expect(onItsSide.view.isMoved()).toBe(false);
    // Far under fit is no different.
    onItsSide.view.restore({ scale: fitted.fit * 0.1, centerX: 640, centerY: 400, free: true });
    expect(onItsSide.view.placement()).toEqual(fitted);
    onItsSide.view.restore({ scale: 0, centerX: 640, centerY: 400, free: false });
    expect(onItsSide.view.placement()).toEqual(fitted);
  });

  it("brings a zoom-in saved on a stage with a larger fit back as that zoom", () => {
    const onItsSide = viewFixture();
    onItsSide.resize(844, 390);
    onItsSide.view.zoomAtCenter(1.25);
    const saved = onItsSide.view.snapshot();
    const upright = viewFixture();
    upright.view.restore(saved);
    expect(upright.view.placement().scale).toBeCloseTo(saved.scale);
    expect(upright.view.isZoomed()).toBe(true);
  });

  it("pans with two fingers, keeping 64 px of desktop on the stage", () => {
    const { view } = viewFixture();
    view.zoomAt(0.6, 300, 400, pinch);
    expect(view.placement().scale).toBeCloseTo(view.placement().fit * 0.6);
    view.panBy(100_000, 100_000);
    expect(view.placement()).toMatchObject({ x: 390 - 64, y: 844 - 64 });
    view.panBy(-200_000, -200_000);
    const { x, y, width, height } = view.placement();
    expect(x + width).toBeCloseTo(64);
    expect(y + height).toBeCloseTo(64);
  });

  it("maps points both ways and keeps the pointer rules", () => {
    const { view } = viewFixture();
    view.zoomAt(0.6, 300, 400, pinch);
    expect(view.placement().scale).toBeCloseTo(view.placement().fit * 0.6);
    const client = view.toClient(700, 350);
    const back = view.toDesktop(client.x, client.y);
    expect(back.x).toBeCloseTo(700);
    expect(back.y).toBeCloseTo(350);
    // Over the empty stage, a point maps to the nearest desktop edge.
    expect(view.toDesktop(0, 0)).toEqual({ x: 0, y: 0 });
    // A point well inside the stage has nothing to follow.
    const placed = view.placement();
    view.keepVisible(client.x, client.y);
    expect(view.placement()).toEqual(placed);
    // A push past the right edge slides the desktop until that edge is a fifth of the stage in.
    view.pushPastEdge(-1000, 0);
    const pushed = view.placement();
    expect(pushed.x + pushed.width).toBeCloseTo(390 - 390 * 0.2);
    view.pushPastEdge(-1000, 0);
    expect(view.placement()).toEqual(pushed);
  });

  it("keeps its zoom and position through the keyboard", () => {
    const { center, resize, view } = viewFixture();
    view.zoomAt(0.6, 300, 400, pinch);
    view.panBy(-20, 30);
    const before = center();
    const scale = view.placement().scale;
    expect(scale).toBeCloseTo(view.placement().fit * 0.6);
    resize(390, 500);
    view.panBy(40, -60);
    resize(390, 844);
    expect(view.placement().scale).toBeCloseTo(scale);
    expect(center().x).toBeCloseTo(before.x);
    expect(center().y).toBeCloseTo(before.y);
  });

  it("refits after a change of remote resolution", () => {
    const { canvas, view } = viewFixture();
    view.zoomAt(0.6, 300, 400, pinch);
    expect(view.placement().scale).toBeCloseTo(view.placement().fit * 0.6);
    expect(view.isZoomed()).toBe(true);
    canvas.width = 1920;
    canvas.height = 1080;
    view.refresh();
    expect(view.placement().scale).toBeCloseTo(390 / 1920);
    expect(view.isZoomed()).toBe(false);
    expect(view.isMoved()).toBe(false);
  });
});

describe("moving the view past the stage edges", () => {
  it("pans a fitted desktop off center", () => {
    const { view } = viewFixture();
    const before = view.placement();
    view.panBy(120, 90);
    expect(view.placement().x).toBeCloseTo(before.x + 120);
    expect(view.placement().y).toBeCloseTo(before.y + 90);
    expect(view.isZoomed()).toBe(false);
  });

  it("pans a zoomed desktop past its corner", () => {
    const { view } = viewFixture();
    view.zoomAt(4, 0, 0);
    view.panBy(150, 110);
    expect(view.placement().x).toBeGreaterThan(0);
    expect(view.placement().y).toBeGreaterThan(0);
  });

  it("always leaves part of the desktop on the stage", () => {
    const { view } = viewFixture();
    view.panBy(100_000, 100_000);
    expect(view.placement()).toMatchObject({ x: 390 - 64, y: 844 - 64 });
    view.panBy(-200_000, -200_000);
    const { x, y, width, height } = view.placement();
    expect(x + width).toBeCloseTo(64);
    expect(y + height).toBeCloseTo(64);
  });

  it("zooms around the nearest desktop point when the fingers are over the empty area", () => {
    const { view } = viewFixture();
    const before = view.placement();
    view.zoomAt(2, 195, 700);
    const after = view.placement();
    expect(after.y + after.height).toBeCloseTo(before.y + before.height);
    expect(after.x).toBeCloseTo(195 - 195 * 2);
  });

  it("recenters when a zoom out reaches fit", () => {
    const { view } = viewFixture();
    const fitted = view.placement();
    view.zoomAt(4, 300, 400);
    view.panBy(-200, 120);
    view.zoomAt(0.001, 100, 100);
    expect(view.isZoomed()).toBe(false);
    expect(view.isMoved()).toBe(false);
    expect(view.placement().x).toBeCloseTo(fitted.x);
    expect(view.placement().y).toBeCloseTo(fitted.y);
  });

  it("recenters a fitted view moved off center when the phone rotates", () => {
    const { resize, view } = viewFixture();
    view.panBy(0, -250);
    resize(844, 390);
    const { x, y, width, height } = view.placement();
    expect(x).toBeCloseTo((844 - width) / 2);
    expect(y).toBeCloseTo((390 - height) / 2);
    expect(view.isMoved()).toBe(false);
  });

  it("treats a zoom that a rotation swallowed as fit, and centers it", () => {
    const { resize, view } = viewFixture({ canvas: { width: 1920, height: 1080 } });
    resize(390, 800);
    view.zoomAt(1.5, 10, 400);
    view.panBy(40, 0);
    resize(844, 390);
    const { x, width, scale, fit } = view.placement();
    expect(scale).toBeCloseTo(fit);
    expect(x).toBeCloseTo((844 - width) / 2);
    expect(view.isMoved()).toBe(false);
  });

  it("keeps its zoom and position while a reconnecting canvas has no size", () => {
    const { canvas, view } = viewFixture();
    view.zoomAt(3, 200, 400);
    view.panBy(30, -40);
    const before = view.placement();
    canvas.width = 0;
    canvas.height = 0;
    view.refresh();
    expect(view.placement()).toEqual(before);
    canvas.width = 1280;
    canvas.height = 800;
    view.refresh();
    expect(view.placement()).toEqual(before);
  });

  it("returns to a saved zoom and position", () => {
    const first = viewFixture();
    first.view.zoomAt(3, 200, 400);
    first.view.panBy(30, -40);
    const saved = first.view.snapshot();
    const before = first.view.placement();
    const second = viewFixture();
    second.view.restore(saved);
    expect(second.view.placement()).toEqual(before);
    expect(second.view.isMoved()).toBe(true);
  });

  it("applies a saved view once the desktop has a size", () => {
    const first = viewFixture();
    first.view.zoomAt(3, 200, 400);
    const saved = first.view.snapshot();
    const before = first.view.placement();
    const second = viewFixture({ canvas: { width: 0, height: 0 } });
    second.view.restore(saved);
    second.canvas.width = 1280;
    second.canvas.height = 800;
    second.view.refresh();
    expect(second.view.placement()).toEqual(before);
  });

  it.each([
    { scale: -1, centerX: 1, centerY: 1, free: true },
    { scale: 1, centerX: Number.NaN, centerY: 1, free: true },
    { scale: 1, centerX: 1, centerY: 1, free: "yes" as unknown as boolean },
  ])("ignores a damaged saved view %#", (saved) => {
    const { view } = viewFixture();
    const before = view.placement();
    view.restore(saved);
    expect(view.placement()).toEqual(before);
  });

  it("tells the host when the stage changed size", () => {
    const { onChange, resize } = viewFixture();
    resize(844, 390);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ resized: true }),
    );
  });

  it("does not move a fitted desktop for a pinch that cannot zoom out", () => {
    const { view } = viewFixture();
    const before = view.placement();
    view.zoomAt(0.5, 40, 100);
    expect(view.placement()).toEqual(before);
    view.setCoveredBottom(700);
    expect(view.placement().y).toBeLessThan(before.y);
  });

  it("fit fills the stage and centers a desktop panned off center", () => {
    const { view } = viewFixture();
    const fitted = view.placement();
    view.panBy(200, -300);
    view.fit();
    expect(view.placement().x).toBeCloseTo(fitted.x);
    expect(view.placement().y).toBeCloseTo(fitted.y);
  });

  it("fit centers a zoomed desktop panned past its edge", () => {
    const { view } = viewFixture();
    const fitted = view.placement();
    view.zoomAt(5, 10, 10);
    view.panBy(300, 300);
    view.fit();
    expect(view.isZoomed()).toBe(false);
    expect(view.placement().scale).toBeCloseTo(fitted.scale);
    expect(view.placement().x).toBeCloseTo(fitted.x);
    expect(view.placement().y).toBeCloseTo(fitted.y);
    view.refresh();
    expect(view.placement().y).toBeCloseTo(fitted.y);
  });

  it("centers again after a change of remote resolution", () => {
    const { canvas, view } = viewFixture();
    view.panBy(100, 100);
    canvas.width = 1024;
    canvas.height = 768;
    view.refresh();
    const { x, y, height } = view.placement();
    expect(x).toBeCloseTo(0);
    expect(y).toBeCloseTo((844 - height) / 2);
  });

  it("restores a moved view after the keyboard closes", () => {
    const { resize, view } = viewFixture();
    view.panBy(100, 60);
    const moved = view.placement();
    resize(390, 500);
    resize(390, 844);
    expect(view.placement().x).toBeCloseTo(moved.x);
    expect(view.placement().y).toBeCloseTo(moved.y);
  });

  it("does not let the following pointer push a desktop past the stage edge", () => {
    const { view } = viewFixture();
    const fitted = view.placement();
    view.keepVisible(2, 2);
    expect(view.placement()).toEqual(fitted);

    view.zoomAt(4, 0, 422);
    expect(view.placement().x).toBeCloseTo(0);
    view.keepVisible(2, 422);
    expect(view.placement().x).toBeCloseTo(0);
  });

  it("slides a little past the edge for a pushed pointer, and never pulls a moved view back", () => {
    const { view } = viewFixture();
    view.zoomAt(4, 0, 422);
    expect(view.placement().x).toBeCloseTo(0);
    // Pushed left at the left edge: the desktop moves right, at most a fifth of the stage.
    view.pushPastEdge(1000, 0);
    expect(view.placement().x).toBeCloseTo(390 * 0.2);
    view.pushPastEdge(1000, 0);
    expect(view.placement().x).toBeCloseTo(390 * 0.2);
    // A view moved further with two fingers stays there.
    view.panBy(150, 0);
    const moved = view.placement().x;
    view.pushPastEdge(10, 0);
    expect(view.placement().x).toBeCloseTo(moved);
    // A push the other way is free to bring it back.
    view.pushPastEdge(-40, 0);
    expect(view.placement().x).toBeCloseTo(moved - 40);
  });

  it("measures the slide from the phone's edge, so a margin already there does not move", () => {
    const { view } = viewFixture();
    // Fitted portrait: about 300 px above the desktop already.
    const rest = view.placement();
    view.pushPastEdge(0, 1000);
    view.pushPastEdge(0, -1000);
    expect(view.placement()).toEqual(rest);
    expect(view.isMoved()).toBe(false);
  });

  it("rests a fitted view a push slid again when the Keys panel covers the bottom", () => {
    const { view } = viewFixture();
    view.pushPastEdge(1000, 0);
    expect(view.placement().x).toBeCloseTo(78);
    // Only the push moved it, so it is not kept as the person's own position.
    expect(view.snapshot().free).toBe(false);
    view.setCoveredBottom(400);
    expect(view.placement().x).toBeCloseTo(0);
    expect(view.placement().y + view.placement().height).toBeLessThanOrEqual(844 - 400 + 0.001);
    expect(view.isMoved()).toBe(false);
  });

  it("brings a fitted view a push slid back resting after the keyboard", () => {
    const { view } = viewFixture();
    view.pushPastEdge(1000, 0);
    view.setKeyboardOpen(true);
    view.setKeyboardOpen(false);
    expect(view.placement().x).toBeCloseTo(0);
    expect(view.isMoved()).toBe(false);
  });

  it("keeps a push on a view the person moved", () => {
    const { view } = viewFixture();
    view.zoomAt(4, 0, 422);
    view.pushPastEdge(1000, 0);
    expect(view.snapshot().free).toBe(true);
    const pushed = view.placement().x;
    view.setCoveredBottom(400);
    expect(view.placement().x).toBeCloseTo(pushed);
  });

  it("slides at least 48 px on a short stage", () => {
    const { resize, view } = viewFixture();
    resize(844, 200);
    const rest = view.placement().y;
    view.pushPastEdge(0, 1000);
    expect(view.placement().y).toBeCloseTo(rest + 48);
  });

  it("brings a desktop panned away back toward the stage for the pointer", () => {
    const { view } = viewFixture();
    view.zoomAt(4, 195, 422);
    view.panBy(100_000, 0);
    const moved = view.placement().x;
    view.keepVisible(389, 422);
    const after = view.placement().x;
    expect(after).toBeLessThan(moved);
    expect(after).toBeGreaterThanOrEqual(0);
  });
});

describe("createRemoteView", () => {
  it("keeps the desktop point under the fingers while zooming", () => {
    const { view } = viewFixture();
    const before = view.toDesktop(200, 422);
    view.zoomAt(4, 200, 422);
    const after = view.toDesktop(200, 422);
    expect(view.isZoomed()).toBe(true);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
  });

  it("zooms around the middle of an offset stage", () => {
    const { box, center, view } = viewFixture();
    box.left = 12;
    box.top = 40;
    view.refresh();
    view.zoomAt(3, 100, 400);
    view.panBy(30, 20);
    const before = center();
    view.zoomAtCenter(1.5);
    const after = center();
    expect(view.placement().scale).toBeCloseTo(view.placement().fit * 3 * 1.5);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
  });

  it("maps desktop points to the screen and back when the stage is offset", () => {
    const { box, view } = viewFixture();
    box.left = 12;
    box.top = 40;
    view.refresh();
    view.zoomAt(4, 200, 422);
    const client = view.toClient(700, 350);
    const back = view.toDesktop(client.x, client.y);
    expect(back.x).toBeCloseTo(700);
    expect(back.y).toBeCloseTo(350);
  });

  it("keeps the center desktop point through rotation while zoomed", () => {
    const { center, resize, view } = viewFixture();
    view.zoomAt(5, 195, 422);
    view.panBy(-60, 40);
    const before = center();
    resize(844, 390);
    const after = center();
    expect(view.isZoomed()).toBe(true);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
  });

  it("restores the saved view when a keyboard-sized height change reverses", () => {
    const { center, resize, style, view } = viewFixture();
    view.zoomAt(5, 195, 422);
    view.panBy(-60, 40);
    const before = center();
    const width = style.width;
    resize(390, 500);
    view.panBy(80, -30);
    resize(390, 844);
    expect(style.width).toBe(width);
    expect(center().x).toBeCloseTo(before.x);
    expect(center().y).toBeCloseTo(before.y);
  });

  it("sees a keyboard that opens over several small resizes", () => {
    const { center, onChange, resize, view } = viewFixture();
    view.zoomAt(5, 195, 422);
    const before = center();
    onChange.mockClear();
    for (const height of [780, 700, 620, 540]) resize(390, height);
    expect(onChange.mock.calls.filter(([, change]) => change.keyboardOpened)).toHaveLength(1);
    view.panBy(80, -30);
    for (const height of [620, 700, 780, 844]) resize(390, height);
    expect(center().x).toBeCloseTo(before.x);
    expect(center().y).toBeCloseTo(before.y);
  });

  it("does not treat a rotation as a keyboard opening", () => {
    const { center, onChange, resize, view } = viewFixture();
    view.zoomAt(5, 195, 422);
    onChange.mockClear();
    resize(844, 390);
    expect(onChange).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ keyboardOpened: false }),
    );
    view.panBy(-100, 0);
    const panned = center();
    resize(390, 844);
    expect(center().x).toBeCloseTo(panned.x);
  });

  it("drops a saved view when the phone rotates with the keyboard open", () => {
    const { center, resize, view } = viewFixture();
    view.zoomAt(5, 195, 422);
    resize(390, 500);
    resize(844, 250);
    view.panBy(-50, 0);
    const panned = center();
    resize(844, 390);
    expect(center().x).toBeCloseTo(panned.x);
  });

  it("does not bring a zoom back after fit while the keyboard is open", () => {
    const { resize, view } = viewFixture();
    view.zoomAt(5, 195, 422);
    resize(390, 500);
    view.fit();
    resize(390, 844);
    expect(view.isZoomed()).toBe(false);
  });

  it("asks noVNC to rescale in the same frame", () => {
    const { rescales, style, view } = viewFixture();
    rescales.length = 0;
    view.zoomAt(4, 200, 422);
    expect(rescales).toHaveLength(1);
    expect(rescales[0]).toEqual({
      width: style.width,
      height: style.height,
      transform: style.transform,
    });
    expect(style.width).toBe(`${1280 * (390 / 1280) * 4}px`);
    expect(style.transform).toMatch(/^translate\(-?[\d.]+px, -?[\d.]+px\)$/);
  });

  it("keeps noVNC's inner wrapper from showing scrollbars or scrolling", () => {
    const { wrapper } = viewFixture();
    expect(wrapper.style.overflow).toBe("clip");
  });

  it("clips the stage without making it a box that focus can scroll", () => {
    const embed = readFileSync(
      path.resolve(import.meta.dirname, "../../computer/embed.html"),
      "utf8",
    );
    // noVNC 1.3 focuses its canvas on every click, and a hidden overflow still scrolls for that.
    expect(embed).toMatch(/\n {6}#stage \{[^}]*overflow: hidden;/);
    expect(embed).toMatch(/@supports \(overflow: clip\) \{\s*#stage \{\s*overflow: clip;\s*\}/);
  });

  it("fills the stage until the canvas has a size, then fits on connect", () => {
    const { canvas, listeners, style } = viewFixture({ canvas: { width: 0, height: 0 } });
    expect(style).toMatchObject({ width: "390px", height: "844px" });
    expect(style.transform).toBe("translate(0px, 0px)");
    canvas.width = 1280;
    canvas.height = 800;
    listeners.get("connect")?.();
    expect(style.height).toBe("243.75px");
    expect(style.transform).toBe("translate(0px, 300.125px)");
  });

  it("pans just enough to keep a point inside the margin", () => {
    const { view } = viewFixture();
    view.zoomAt(5, 195, 422);
    const point = view.toDesktop(195, 422);
    const client = view.toClient(point.x + 300, point.y);
    view.keepVisible(client.x, client.y);
    expect(view.toClient(point.x + 300, point.y).x).toBeCloseTo(390 - 32);
  });

  it("reports changes after creation, so a host can use the view in its callback", () => {
    const { onChange, view } = viewFixture();
    expect(onChange).not.toHaveBeenCalled();
    view.refresh();
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ width: 390 }),
      expect.objectContaining({ keyboardOpened: false }),
    );
  });

  it("follows stage resizes and remote desktop size changes", () => {
    const resizeObservers = stubObserver("ResizeObserver");
    const mutationObservers = stubObserver("MutationObserver");
    const { box, canvas, style } = viewFixture();
    box.width = 844;
    box.height = 390;
    resizeObservers[0]?.callback();
    expect(style.height).toBe("390px");
    canvas.width = 800;
    canvas.height = 800;
    mutationObservers[0]?.callback();
    expect(style.width).toBe("390px");
  });

  it("gives the target and wrapper back on detach", () => {
    const resizeObservers = stubObserver("ResizeObserver");
    const { listeners, rescales, stageListeners, style, view, wrapper } = viewFixture();
    expect([...stageListeners.keys()]).toEqual(["scroll"]);
    view.zoomAt(4, 200, 422);
    rescales.length = 0;
    view.detach();
    expect(style).toMatchObject({ width: "100%", height: "100%", transform: "" });
    expect(wrapper.style.overflow).toBe("auto");
    expect(rescales).toHaveLength(1);
    expect(listeners.size).toBe(0);
    expect(stageListeners.size).toBe(0);
    expect(resizeObservers[0]?.observed).toEqual([]);
  });

  it("ignores a zoom factor that is not a positive finite number", () => {
    const { style, view } = viewFixture();
    view.zoomAt(2, 195, 422);
    const width = style.width;
    for (const factor of [Number.NaN, Number.POSITIVE_INFINITY, 0, -2]) {
      view.zoomAt(factor, 195, 422);
      expect(style.width).toBe(width);
    }
    expect(view.isZoomed()).toBe(true);
  });

  it("makes the handle a no-op after detach", () => {
    const { onChange, rescales, style, view } = viewFixture();
    view.zoomAt(4, 200, 422);
    view.detach();
    const after = { ...style };
    onChange.mockClear();
    rescales.length = 0;
    view.zoomAt(2, 100, 100);
    view.panBy(30, 30);
    view.keepVisible(1, 1);
    view.fit();
    view.refresh();
    view.detach();
    expect(style).toEqual(after);
    expect(onChange).not.toHaveBeenCalled();
    expect(rescales).toHaveLength(0);
  });

  it("does not read a rotation delivered as two resizes as a keyboard", () => {
    vi.useFakeTimers();
    try {
      const { center, onChange, resize, view } = viewFixture();
      view.zoomAt(5, 195, 422);
      onChange.mockClear();
      resize(844, 844);
      resize(844, 390);
      expect(onChange.mock.calls.some(([, change]) => change.keyboardOpened)).toBe(false);
      view.panBy(-100, 0);
      const panned = center();
      vi.advanceTimersByTime(1000);
      resize(844, 390);
      expect(center().x).toBeCloseTo(panned.x);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still sees a keyboard once a rotation has settled", () => {
    vi.useFakeTimers();
    try {
      const { onChange, resize } = viewFixture();
      resize(844, 844);
      resize(844, 390);
      vi.advanceTimersByTime(1000);
      onChange.mockClear();
      resize(844, 200);
      expect(onChange.mock.calls.filter(([, change]) => change.keyboardOpened)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clamps desktop points to the last pixel", () => {
    const { view } = viewFixture();
    expect(view.toDesktop(100_000, 100_000)).toEqual({ x: 1279, y: 799 });
    expect(view.toDesktop(-100_000, -100_000)).toEqual({ x: 0, y: 0 });
  });

  it("reports the current placement", () => {
    const { view } = viewFixture();
    expect(view.placement().scale).toBeCloseTo(390 / 1280);
    view.zoomAt(4, 195, 422);
    expect(view.placement().scale).toBeCloseTo((390 / 1280) * 4);
    expect(view.placement().fit).toBeCloseTo(390 / 1280);
  });

  it("V06: a second height change keeps the first saved view", () => {
    const { center, resize, view } = viewFixture();
    view.zoomAt(5, 195, 422);
    view.panBy(-60, 40);
    const before = center();
    resize(390, 500);
    view.panBy(80, -30);
    const panned = center();
    resize(390, 760);
    expect(center().x).toBeCloseTo(panned.x);
    expect(center().y).toBeCloseTo(panned.y);
    resize(390, 460);
    resize(390, 844);
    expect(center().x).toBeCloseTo(before.x);
    expect(center().y).toBeCloseTo(before.y);
  });

  it("V08: split-screen without a keyboard signal saves no view", () => {
    const { center, onChange, resize, view } = viewFixture();
    view.setKeyboardOpen(false);
    view.zoomAt(5, 195, 422);
    view.panBy(-60, 40);
    onChange.mockClear();
    resize(390, 420);
    expect(onChange.mock.calls.some(([, change]) => change.keyboardOpened)).toBe(false);
    view.panBy(30, 0);
    const panned = center();
    resize(390, 844);
    expect(center().x).toBeCloseTo(panned.x);
    expect(center().y).toBeCloseTo(panned.y);
  });

  it("V08: restores the view from before a reported keyboard, once the stage grows back", () => {
    const { center, onChange, resize, view } = viewFixture();
    view.setKeyboardOpen(false);
    view.zoomAt(5, 195, 422);
    const before = center();
    view.setKeyboardOpen(true);
    resize(390, 500);
    view.panBy(80, -30);
    const panned = center();
    view.setKeyboardOpen(false);
    expect(center().x).toBeCloseTo(panned.x);
    onChange.mockClear();
    resize(390, 844);
    expect(center().x).toBeCloseTo(before.x);
    expect(center().y).toBeCloseTo(before.y);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ restored: true }),
    );
  });

  it("V08: asks to keep the pointer visible only when a reported keyboard resizes the stage", () => {
    const { onChange, resize, view } = viewFixture();
    view.setKeyboardOpen(true);
    onChange.mockClear();
    resize(390, 500);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ keyboardOpened: true }),
    );
    onChange.mockClear();
    view.refresh();
    expect(onChange).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ keyboardOpened: false }),
    );
  });

  it("V09: a floating keyboard that never resizes the stage restores at once", () => {
    const { center, view } = viewFixture();
    view.setKeyboardOpen(false);
    view.zoomAt(5, 195, 422);
    const before = center();
    view.setKeyboardOpen(true);
    view.panBy(80, -30);
    view.setKeyboardOpen(false);
    expect(center().x).toBeCloseTo(before.x);
    expect(center().y).toBeCloseTo(before.y);
  });

  it("V10: the pointer stays above an open Keys panel", () => {
    const { view } = viewFixture();
    view.zoomAt(5, 195, 422);
    view.setCoveredBottom(300);
    const point = view.toDesktop(195, 700);
    view.keepVisible(195, 700);
    expect(view.toClient(point.x, point.y).y).toBeCloseTo(844 - 300 - 32);
    expect(view.visibleBox()).toMatchObject({ top: 0, height: 544 });
  });

  it("V11: bottom desktop rows can pan above the Keys panel", () => {
    const { view } = viewFixture();
    view.zoomAt(5, 195, 422);
    view.setCoveredBottom(300);
    view.panBy(0, -100_000);
    expect(view.toClient(640, 800).y).toBeLessThanOrEqual(844 - 300);
    view.panBy(0, 100_000);
    expect(view.toClient(640, 0).y).toBeGreaterThanOrEqual(0);
  });

  it("V11: at fit, a panel over the desktop lifts it only as far as needed", () => {
    const { resize, view } = viewFixture();
    resize(844, 390);
    view.setCoveredBottom(150);
    expect(view.placement().y).toBe(0);
    view.keepVisible(400, 380);
    expect(view.placement().y).toBeCloseTo(390 - 150 - view.placement().height);
    view.setCoveredBottom(0);
    expect(view.placement().y).toBeCloseTo(0);
  });

  it("V11: keeps part of a short stage usable under a tall panel", () => {
    const { resize, view } = viewFixture();
    resize(844, 130);
    view.setCoveredBottom(122);
    expect(view.visibleBox().height).toBeCloseTo(130 * 0.4);
    view.panBy(0, -100_000);
    expect(view.toClient(640, 800).y).toBeCloseTo(130 * 0.4);
  });

  it("V08: restores when a reported keyboard is dismissed without losing focus", () => {
    const { center, onChange, resize, view } = viewFixture();
    view.setKeyboardOpen(false);
    view.zoomAt(5, 195, 422);
    const before = center();
    view.setKeyboardOpen(true);
    resize(390, 500);
    view.panBy(80, -30);
    onChange.mockClear();
    resize(390, 844);
    expect(center().x).toBeCloseTo(before.x);
    expect(center().y).toBeCloseTo(before.y);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ restored: true }),
    );
  });

  it("R19: reports a keyboard dismissed without losing focus, once", () => {
    const { onKeyboardClosed, resize, view } = viewFixture();
    view.setKeyboardOpen(false);
    view.setKeyboardOpen(true);
    resize(390, 500);
    expect(onKeyboardClosed).not.toHaveBeenCalled();
    resize(390, 844);
    expect(onKeyboardClosed).toHaveBeenCalledOnce();
    resize(390, 844);
    expect(onKeyboardClosed).toHaveBeenCalledOnce();
  });

  it("R19: does not report a close the host already signalled", () => {
    const { onKeyboardClosed, resize, view } = viewFixture();
    view.setKeyboardOpen(false);
    view.setKeyboardOpen(true);
    resize(390, 500);
    view.setKeyboardOpen(false);
    resize(390, 844);
    expect(onKeyboardClosed).not.toHaveBeenCalled();
  });

  it("R19: reports a close seen by height on an app that sends no keyboard signal", () => {
    const { onKeyboardClosed, resize } = viewFixture();
    resize(390, 500);
    expect(onKeyboardClosed).not.toHaveBeenCalled();
    resize(390, 844);
    expect(onKeyboardClosed).toHaveBeenCalledOnce();
  });

  it("V11: a very short stage still counts one row of keys as covered", () => {
    const { resize, view } = viewFixture();
    resize(844, 90);
    view.setCoveredBottom(200);
    expect(view.visibleBox().height).toBeCloseTo(34);
  });

  it("V11: the Keys panel's CSS leaves clear the share the view assumes", () => {
    const embed = readFileSync(
      path.resolve(import.meta.dirname, "../../computer/embed.html"),
      "utf8",
    );
    const clear = Math.round((1 - MAX_COVERED_SHARE) * 100);
    expect(embed).toContain(`--keys-clear-top: max(8px, min(${clear}cqh, 100cqh - 56px));`);
    expect(embed).toMatch(
      /#mobile-key-bar \{[^}]*max-height: calc\(100% - var\(--keys-clear-top\) \+ 8px\);/,
    );
  });

  it("V15: a remote resolution change refits and reports both sizes", () => {
    const { canvas, onChange, view } = viewFixture();
    view.zoomAt(4, 195, 422);
    onChange.mockClear();
    canvas.width = 1920;
    canvas.height = 1080;
    view.refresh();
    expect(view.isZoomed()).toBe(false);
    expect(view.placement().scale).toBeCloseTo(390 / 1920);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        desktopChange: {
          from: { width: 1280, height: 800 },
          to: { width: 1920, height: 1080 },
        },
      }),
    );
  });

  it("V15: notices a resolution change made while the stage had no size", () => {
    const { box, canvas, onChange, view } = viewFixture();
    box.width = 0;
    view.refresh();
    canvas.width = 1920;
    canvas.height = 1080;
    box.width = 390;
    onChange.mockClear();
    view.refresh();
    expect(onChange).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        desktopChange: {
          from: { width: 1280, height: 800 },
          to: { width: 1920, height: 1080 },
        },
      }),
    );
  });

  it("V15: a resolution change drops a saved keyboard view", () => {
    const { canvas, resize, view } = viewFixture();
    view.zoomAt(4, 195, 422);
    resize(390, 500);
    canvas.width = 1920;
    canvas.height = 1080;
    view.refresh();
    resize(390, 844);
    expect(view.isZoomed()).toBe(false);
  });

  it("makes the covered area and keyboard signal no-ops after detach", () => {
    const { onChange, view } = viewFixture();
    view.detach();
    onChange.mockClear();
    view.setCoveredBottom(100);
    view.setKeyboardOpen(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("ships in the computer image", () => {
    const root = path.resolve(import.meta.dirname, "../../computer");
    expect(readFileSync(path.join(root, "Dockerfile"), "utf8")).toMatch(
      /COPY --chmod=644 remote-view\.js \/usr\/share\/novnc\/remote-view\.js/,
    );
    expect(readFileSync(path.join(root, "start.sh"), "utf8")).toMatch(
      /"\$NOVNC_ROOT\/remote-view\.js"/,
    );
    expect(COMPUTER_IMAGE_CONTEXT_FILES).toContain("remote-view.js");
  });
});
