import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachRemoteTrackpad } from "../../computer/remote-trackpad.js";
import { createRemoteView } from "../../computer/remote-view.js";

type Point = { id: number; x: number; y: number };
type Listener = (event: never) => void;

const STAGE = { left: 0, top: 0, width: 1280, height: 800 };
const REAL_MOUSE_MOVE = { isTrusted: true, movementX: 4, movementY: 2 };
const PAST_DOUBLE_TAP_MS = 250;

class Hub {
  listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, event: unknown = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event as never);
  }
}

class FakeInputEvent {
  type: string;
  clientX: number;
  clientY: number;
  constructor(type: string, init: { clientX?: number; clientY?: number }) {
    this.type = type;
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
  }
}

/** The real view and trackpad on a 1280x800 stage showing a 1280x800 desktop. */
function takeoverFixture({ connected = true } = {}) {
  const style: Record<string, string> = { width: "100%", height: "100%", transform: "" };
  const canvasBox = () => {
    const match = style.transform?.match(/translate\((.+)px, (.+)px\)/);
    const left = Number(match?.[1] ?? 0);
    const top = Number(match?.[2] ?? 0);
    return { left, top, width: Number.parseFloat(style.width ?? "0"), height: 0 };
  };
  const delivered: { type: string; x: number; y: number }[] = [];
  const canvas = {
    width: connected ? 1280 : 0,
    height: connected ? 800 : 0,
    parentElement: { style: { overflow: "auto" } },
    getBoundingClientRect: canvasBox,
    dispatchEvent(event: FakeInputEvent) {
      delivered.push({ type: event.type, x: event.clientX, y: event.clientY });
      return true;
    },
  };
  const surface = { style, querySelector: () => canvas };
  const stage = Object.assign(new Hub(), {
    getBoundingClientRect: () => ({ ...STAGE }),
    contains: (target: unknown) => target === canvas,
  });
  const rfb = Object.assign(new Hub(), { viewOnly: false, scaleViewport: true, sendKey() {} });
  const pointer = {
    hidden: true,
    style: { transform: "" },
    toggleAttribute(name: string, on: boolean) {
      if (name === "hidden") this.hidden = on;
    },
  };
  const toggle = Object.assign(new Hub(), {
    hidden: true,
    setAttribute() {},
    classList: { toggle() {} },
  });
  const windowTarget = new Hub();
  const documentTarget = Object.assign(new Hub(), {
    defaultView: windowTarget,
    body: {},
    documentElement: { classList: { toggle() {}, remove() {} } },
    getElementById: () => null,
  });

  let trackpad: ReturnType<typeof attachRemoteTrackpad> | null = null;
  const view = createRemoteView({
    stage,
    screen: surface,
    rfb,
    onChange: (_placement, change) => trackpad?.viewChanged(change),
  });
  trackpad = attachRemoteTrackpad(rfb, {
    toggle,
    stage,
    surface,
    pointer,
    view,
    documentTarget,
  });

  const fire = (type: string, active: Point[], changed: Point[] = active) => {
    const toTouch = ({ id, x, y }: Point) => ({
      identifier: id,
      clientX: x,
      clientY: y,
      target: canvas,
    });
    stage.fire(type, {
      cancelable: true,
      preventDefault() {},
      stopPropagation() {},
      touches: active.map(toTouch),
      changedTouches: changed.map(toTouch),
    });
  };
  /** Slides one finger by this much, then waits out any tap handling. */
  const slide = (dx: number, dy: number) => {
    const start = { id: 1, x: 300, y: 300 };
    const end = { id: 1, x: start.x + dx, y: start.y + dy };
    fire("touchstart", [start]);
    fire("touchmove", [{ id: 1, x: start.x + Math.sign(dx) * 10, y: start.y }]);
    fire("touchmove", [end]);
    fire("touchend", [], [end]);
    vi.advanceTimersByTime(PAST_DOUBLE_TAP_MS);
  };
  const tap = (x: number, y: number) => {
    const point = { id: 1, x, y };
    fire("touchstart", [point]);
    fire("touchend", [], [point]);
    vi.advanceTimersByTime(PAST_DOUBLE_TAP_MS);
  };
  return { canvas, delivered, fire, pointer, slide, stage, tap, toggle, trackpad, view };
}

function expectOnStage(point: { x: number; y: number } | null) {
  expect(point).not.toBeNull();
  expect(point?.x).toBeGreaterThanOrEqual(STAGE.left);
  expect(point?.x).toBeLessThanOrEqual(STAGE.left + STAGE.width);
  expect(point?.y).toBeGreaterThanOrEqual(STAGE.top);
  expect(point?.y).toBeLessThanOrEqual(STAGE.top + STAGE.height);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("MouseEvent", FakeInputEvent);
  vi.stubGlobal("WheelEvent", FakeInputEvent);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("turning the trackpad back on after a mouse took over", () => {
  it("brings a pointer the mouse's zoom and pan left off stage back, and taps there", () => {
    const { delivered, slide, stage, tap, toggle, trackpad, view } = takeoverFixture();
    slide(292, 175);
    stage.fire("mousemove", REAL_MOUSE_MOVE);
    expect(trackpad.isEnabled()).toBe(false);
    view.zoomAt(2, 640, 400);
    view.panBy(640, 400);
    expect(view.placement()).toMatchObject({ scale: 2, x: 0, y: 0 });
    expect(trackpad.pointerClient()?.x).toBeGreaterThan(STAGE.width);

    toggle.fire("click");

    expect(trackpad.isEnabled()).toBe(true);
    const visible = trackpad.pointerClient();
    expectOnStage(visible);
    delivered.length = 0;
    tap(400, 300);
    const press = delivered.find((event) => event.type === "mousedown");
    expectOnStage(press ?? null);
    expect(press?.x).toBeCloseTo(visible?.x ?? Number.NaN);
    expect(press?.y).toBeCloseTo(visible?.y ?? Number.NaN);
  });

  it("draws the rescued pointer where the next tap will land", () => {
    const { pointer, slide, stage, toggle, trackpad, view } = takeoverFixture();
    slide(292, 175);
    stage.fire("mousemove", REAL_MOUSE_MOVE);
    view.zoomAt(2, 640, 400);
    view.panBy(640, 400);
    toggle.fire("click");
    const client = trackpad.pointerClient();
    expect(pointer.hidden).toBe(false);
    expect(pointer.style.transform).toBe(`translate(${client?.x}px, ${client?.y}px)`);
  });

  it("leaves a pointer that is still visible on its desktop point", () => {
    const { slide, stage, toggle, trackpad, view } = takeoverFixture();
    slide(100, 50);
    const before = trackpad.pointerClient();
    stage.fire("mousemove", REAL_MOUSE_MOVE);
    view.zoomAt(2, before?.x ?? 0, before?.y ?? 0);
    const zoomed = trackpad.pointerClient();
    toggle.fire("click");
    expect(trackpad.pointerClient()).toEqual(zoomed);
  });

  it("does not nudge a pointer parked on the desktop's edge at fit", () => {
    const { slide, stage, toggle, trackpad, view } = takeoverFixture();
    slide(-2000, -2000);
    // Pushing on past the corner slid the view; Fit puts it back with the pointer parked.
    view.fit();
    expect(trackpad.pointerClient()).toEqual({ x: 0, y: 0 });
    stage.fire("mousemove", REAL_MOUSE_MOVE);
    toggle.fire("click");
    expect(trackpad.pointerClient()).toEqual({ x: 0, y: 0 });
  });

  it("keeps the pointer hidden when there is no desktop yet", () => {
    const { pointer, toggle, trackpad } = takeoverFixture({ connected: false });
    toggle.fire("click");
    toggle.fire("click");
    expect(trackpad.isEnabled()).toBe(true);
    expect(trackpad.pointerClient()).toBeNull();
    expect(pointer.hidden).toBe(true);
  });
});

describe("keeping the pointer usable through view changes", () => {
  it("brings the pointer back on stage after a keyboard restore", () => {
    const { slide, trackpad, view } = takeoverFixture();
    view.setKeyboardOpen(false);
    view.zoomAt(2, 640, 400);
    view.setKeyboardOpen(true);
    slide(1200, 760);
    expect(view.placement().x).toBeLessThan(-640);
    view.setKeyboardOpen(false);
    expect(view.placement().x).toBeCloseTo(-640);
    expectOnStage(trackpad.pointerClient());
  });

  it("leaves a pointer that a restore keeps on stage where it is", () => {
    const { trackpad, view } = takeoverFixture();
    view.setKeyboardOpen(false);
    view.zoomAt(2, 640, 400);
    const before = trackpad.pointerClient();
    view.setKeyboardOpen(true);
    view.panBy(30, 20);
    view.setKeyboardOpen(false);
    expect(trackpad.pointerClient()).toEqual(before);
  });

  it("does not move an on-stage pointer near the edge when re-enabled while zoomed", () => {
    const { stage, toggle, trackpad, view } = takeoverFixture();
    view.zoomAt(2, 640, 400);
    view.panBy(636, 0);
    const before = trackpad.pointerClient();
    expect(before?.x).toBeCloseTo(1276);
    stage.fire("mousemove", REAL_MOUSE_MOVE);
    toggle.fire("click");
    expect(trackpad.isEnabled()).toBe(true);
    expect(trackpad.pointerClient()).toEqual(before);
  });

  it("V10: keeps the pointer above the Keys panel when it opens over the pointer", () => {
    const { slide, trackpad, view } = takeoverFixture();
    view.zoomAt(2, 640, 400);
    slide(0, 200);
    expect(trackpad.pointerClient()?.y).toBeGreaterThan(500);
    view.setCoveredBottom(400);
    expect(trackpad.pointerClient()?.y).toBeLessThanOrEqual(400 - 32 + 0.001);
  });

  it("V10: follows the pointer above the panel at fit, too", () => {
    const { slide, trackpad, view } = takeoverFixture();
    view.setCoveredBottom(300);
    slide(0, 100);
    expect(trackpad.pointerClient()?.y).toBeCloseTo(500 - 32);
  });

  it("V15: keeps the pointer on the same part of the screen after a resolution change", () => {
    const { canvas, delivered, slide, tap, trackpad, view } = takeoverFixture();
    slide(292, 175);
    const before = trackpad.pointerClient();
    canvas.width = 1920;
    canvas.height = 1200;
    view.refresh();
    const after = trackpad.pointerClient();
    expect(after?.x).toBeCloseTo(before?.x ?? Number.NaN);
    expect(after?.y).toBeCloseTo(before?.y ?? Number.NaN);
    delivered.length = 0;
    tap(10, 10);
    expect(delivered.map((event) => event.type)).toEqual(["mousemove", "mousedown", "mouseup"]);
    expect(delivered[1]?.x).toBeCloseTo(after?.x ?? Number.NaN);
  });

  it("keeps an on-stage pointer on its desktop point when a two-finger pan moves the view", () => {
    const { fire, slide, trackpad, view } = takeoverFixture();
    slide(-2000, -2000);
    view.fit();
    expect(trackpad.pointerClient()).toEqual({ x: 0, y: 0 });
    const a = { id: 1, x: 300, y: 300 };
    const b = { id: 2, x: 600, y: 300 };
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, y: 340 },
      { ...b, y: 340 },
    ]);
    expect(trackpad.pointerClient()).toEqual({ x: 0, y: 40 });
  });

  it("test 12: a touch landing just after a dock control moved sends nothing", () => {
    const { delivered, tap, trackpad } = takeoverFixture();
    trackpad.suppressTaps();
    tap(400, 300);
    expect(delivered).toEqual([]);
    vi.advanceTimersByTime(400);
    tap(400, 300);
    expect(delivered.map((event) => event.type)).toEqual(["mousemove", "mousedown", "mouseup"]);
  });
});
