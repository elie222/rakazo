import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachRemoteTrackpad } from "../../computer/remote-trackpad.js";
import { createRemoteView } from "../../computer/remote-view.js";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-image-files.js";

type Point = { id: number; x: number; y: number };
type GestureSettings = { mode: "gap" | "three"; gapPx: number };
type Sent = { type: string; button: number; x: number; y: number; viaOverlay: boolean };

/** A minimal event target whose listeners the test can fire directly. */
class Hub {
  listeners = new Map<string, Set<(event: never) => void>>();
  addEventListener(type: string, listener: (event: never) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: (event: never) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string, event: unknown = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event as never);
  }
  get listenerCount() {
    return [...this.listeners.values()].reduce((total, set) => total + set.size, 0);
  }
}

/** Like a browser's MouseEvent, it rounds coordinates to whole CSS pixels. */
class FakeInputEvent {
  type: string;
  button: number;
  deltaX: number;
  deltaY: number;
  #clientX: number;
  #clientY: number;
  constructor(
    type: string,
    init: { clientX?: number; clientY?: number; button?: number; deltaX?: number; deltaY?: number },
  ) {
    this.type = type;
    this.button = init.button ?? 0;
    this.deltaX = init.deltaX ?? 0;
    this.deltaY = init.deltaY ?? 0;
    this.#clientX = Math.trunc(init.clientX ?? 0);
    this.#clientY = Math.trunc(init.clientY ?? 0);
  }
  get clientX() {
    return this.#clientX;
  }
  get clientY() {
    return this.#clientY;
  }
}

function cancelableEvent(extra: object = {}) {
  return {
    cancelable: true,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    ...extra,
  };
}

/** The real view over a fake noVNC target whose canvas box behaves as noVNC's does. */
function trackpadFixture(
  options: {
    viewOnly?: boolean;
    connected?: boolean;
    modifiers?: (fn: () => void, hold?: { shift?: boolean }) => void;
    gestureSettings?: () => GestureSettings;
  } = {},
) {
  const stageBox = { left: 0, top: 0, width: 390, height: 844 };
  // A clipped box that script and focus can still scroll, as #stage was with overflow: hidden.
  const stage = Object.assign(new Hub(), {
    scrollLeft: 0,
    scrollTop: 0,
    getBoundingClientRect: () => ({ ...stageBox }),
    contains: (target: unknown) => target === stage || target === surface || target === canvas,
  });
  const wrapper = { style: { overflow: "auto" } };
  const style: Record<string, string> = {
    position: "",
    left: "",
    top: "",
    width: "100%",
    height: "100%",
    transform: "",
  };
  const sent: Sent[] = [];
  const wheels: { deltaX: number; deltaY: number; x: number; y: number }[] = [];
  const order: string[] = [];

  const translated = () => {
    const match = style.transform?.match(/translate\((.+)px, (.+)px\)/);
    return { x: Number(match?.[1] ?? 0), y: Number(match?.[2] ?? 0) };
  };
  const screenBox = () => ({
    left: stageBox.left + translated().x - stage.scrollLeft,
    top: stageBox.top + translated().y - stage.scrollTop,
    width: Number.parseFloat(style.width ?? "0"),
    height: Number.parseFloat(style.height ?? "0"),
  });
  // noVNC 1.3 focuses its canvas on mousedown without preventScroll. When the desktop's top edge
  // is inside the stage and its bottom runs past it, Chrome scrolls the stage to line the canvas
  // top up with the stage top. The browser reports the scroll later, with the next frame.
  const focusCanvas = () => {
    const { y } = translated();
    const height = Number.parseFloat(style.height ?? "0");
    if (y <= 0 || y + height <= stageBox.height) return;
    stage.scrollTop = Math.min(y, y + height - stageBox.height);
    setTimeout(() => stage.fire("scroll"), 16);
  };
  // noVNC scales the canvas to exactly the box it measures.
  const canvasBox = () => {
    const box = screenBox();
    return { ...box, right: box.left + box.width, bottom: box.top + box.height };
  };
  const toRemote = (clientX: number, clientY: number) => {
    const box = canvasBox();
    const scale = screenBox().width / canvas.width;
    const x = clientX >= box.right ? box.width - 1 : Math.max(0, clientX - box.left);
    const y = clientY >= box.bottom ? box.height - 1 : Math.max(0, clientY - box.top);
    return { x: x / scale, y: y / scale };
  };
  const record = (event: FakeInputEvent, viaOverlay: boolean) => {
    const point = toRemote(event.clientX, event.clientY);
    if (event.type === "wheel") {
      wheels.push({ deltaX: event.deltaX, deltaY: event.deltaY, ...point });
      order.push(`wheel:${event.deltaY}`);
      return;
    }
    sent.push({ type: event.type, button: event.button, viaOverlay, ...point });
    order.push(event.type);
    if (event.type === "mousedown") overlay.style.display = "";
  };
  const canvas = {
    width: options.connected === false ? 0 : 1280,
    height: options.connected === false ? 0 : 800,
    parentElement: wrapper,
    getBoundingClientRect: canvasBox,
    dispatchEvent(event: FakeInputEvent) {
      if (event.type === "mousedown") focusCanvas();
      record(event, false);
      return true;
    },
  };
  const overlay = {
    style: { display: "none" },
    // noVNC's capture proxy clones the event with its constructor before forwarding it.
    dispatchEvent(event: FakeInputEvent) {
      const Clone = event.constructor as typeof FakeInputEvent;
      record(new Clone(event.type, event), true);
      this.style.display = "none";
      return true;
    },
  };
  let canvasAttached = true;
  const surface = { style, querySelector: () => (canvasAttached ? canvas : null) };

  // noVNC's own keyboard on its canvas, which sends a hardware key straight to the computer.
  const keyDownList: Record<string, number> = {};
  const rfb = Object.assign(new Hub(), {
    viewOnly: options.viewOnly === true,
    scaleViewport: true,
    _keyboard: { _keyDownList: keyDownList },
    sendKey: (keysym: number, code?: string, down?: boolean) => {
      order.push(`key:${keysym}:${code}:${down}`);
    },
  });
  const pointer = {
    hidden: true,
    style: { transform: "" },
    toggleAttribute(name: string, on: boolean) {
      if (name === "hidden") this.hidden = on;
    },
  };
  const toggleAttributes = new Map<string, string>();
  const toggle = Object.assign(new Hub(), {
    hidden: true,
    setAttribute: (name: string, value: string) => toggleAttributes.set(name, value),
    classList: { toggle: () => {} },
  });
  const rootClasses = new Set<string>();
  const windowTarget = Object.assign(new Hub(), {
    scrollX: 0,
    scrollY: 0,
    scrollTo: vi.fn(),
    visualViewport: new Hub(),
  });
  const documentTarget = Object.assign(new Hub(), {
    defaultView: windowTarget,
    body: { scrollTop: 0, scrollLeft: 0 },
    documentElement: {
      classList: {
        toggle: (name: string, on: boolean) =>
          on ? rootClasses.add(name) : rootClasses.delete(name),
        remove: (name: string) => rootClasses.delete(name),
      },
    },
    getElementById: (id: string) => (id === "noVNC_mouse_capture_elem" ? overlay : null),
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
    ...(options.modifiers ? { modifiers: options.modifiers } : {}),
    ...(options.gestureSettings ? { gestureSettings: options.gestureSettings } : {}),
  });

  const finger = ({ id, x, y }: Point) => ({
    identifier: id,
    clientX: x,
    clientY: y,
    target: canvas,
  });
  const fire = (type: string, active: Point[], changed: Point[] = active) => {
    const event = cancelableEvent({
      touches: active.map(finger),
      changedTouches: changed.map(finger),
    });
    stage.fire(type, event);
    return event;
  };
  const tap = (point: Point) => {
    fire("touchstart", [point]);
    fire("touchend", [], [point]);
  };
  const startDrag = () => {
    const first = { id: 1, x: 100, y: 500 };
    const second = { id: 2, x: 100, y: 500 };
    tap(first);
    vi.advanceTimersByTime(60);
    fire("touchstart", [second]);
    fire("touchmove", [{ ...second, x: 130 }]);
  };
  const resizeStage = (width: number, height: number) => {
    stageBox.width = width;
    stageBox.height = height;
    view.refresh();
  };
  // A position change alone: a ResizeObserver would not fire, so nothing refreshes the view.
  const moveStage = (top: number) => {
    stageBox.top = top;
  };
  // Real noVNC removes its screen before it fires "disconnect".
  const removeCanvas = () => {
    canvasAttached = false;
  };
  const pointerClient = () => {
    const match = pointer.style.transform.match(/translate\((.+)px, (.+)px\)/);
    return { x: Number(match?.[1]), y: Number(match?.[2]) };
  };
  const types = () => sent.map((event) => event.type);
  return {
    canvas,
    documentTarget,
    fire,
    finger,
    keyDownList,
    moveStage,
    order,
    overlay,
    pointer,
    pointerClient,
    removeCanvas,
    resizeStage,
    rfb,
    rootClasses,
    sent,
    stage,
    startDrag,
    tap,
    toggle,
    toggleAttributes,
    trackpad,
    types,
    view,
    wheels,
    windowTarget,
  };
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

describe("attachRemoteTrackpad", () => {
  it("shows the pointer at connect without sending input", () => {
    const { canvas, order, pointer, pointerClient, rfb, view } = trackpadFixture({
      connected: false,
    });
    expect(pointer.hidden).toBe(true);
    canvas.width = 1280;
    canvas.height = 800;
    rfb.fire("connect");
    expect(pointer.hidden).toBe(false);
    const center = view.toClient(640, 400);
    expect(pointerClient().x).toBeCloseTo(center.x);
    expect(pointerClient().y).toBeCloseTo(center.y);
    expect(order).toEqual([]);
  });

  it("sends the first move with the first real gesture", () => {
    const { fire, sent } = trackpadFixture();
    const finger = { id: 1, x: 100, y: 500 };
    fire("touchstart", [finger]);
    expect(sent).toEqual([]);
    fire("touchmove", [{ ...finger, x: 120 }]);
    expect(sent.map((event) => event.type)).toEqual(["mousemove"]);
  });

  it("moves relative to the finger, past the dead zone, with fractional gain", () => {
    const { fire, pointerClient, sent } = trackpadFixture();
    const before = pointerClient();
    const finger = { id: 1, x: 100, y: 500 };
    fire("touchstart", [finger]);
    fire("touchmove", [{ ...finger, x: 104 }]);
    expect(sent).toEqual([]);
    fire("touchmove", [{ ...finger, x: 116 }]);
    fire("touchmove", [{ ...finger, x: 117 }]);
    // 16 px minus the 6 px dead zone, then 1 px, at 1.5 gain.
    expect(pointerClient().x - before.x).toBeCloseTo(11 * 1.5);
    expect(pointerClient().y).toBeCloseTo(before.y);
  });

  it("keeps the pointer on the desktop", () => {
    const { fire, sent } = trackpadFixture();
    const finger = { id: 1, x: 100, y: 500 };
    fire("touchstart", [finger]);
    fire("touchmove", [{ ...finger, x: 5000, y: -5000 }]);
    const last = sent.at(-1);
    expect(last?.x).toBeLessThanOrEqual(1279);
    expect(last?.x).toBeGreaterThan(1270);
    expect(last?.y).toBe(0);
  });

  it("slides the view a little when the finger pushes the pointer on past an edge", () => {
    const { fire, sent, view } = trackpadFixture();
    // Fitted on a 390x844 stage: edge to edge across, about 300 px of room above and below.
    const rest = view.placement();
    expect(rest.x).toBeCloseTo(0);
    expect(rest.y).toBeCloseTo(300, 0);
    const finger = { id: 1, x: 100, y: 500 };
    fire("touchstart", [finger]);
    fire("touchmove", [{ ...finger, x: -5000 }]);
    expect(sent.at(-1)?.x).toBe(0);
    // At most a fifth of the stage in from the phone's edge.
    expect(view.placement().x).toBeCloseTo(390 * 0.2);
    fire("touchmove", [{ ...finger, x: -6000 }]);
    expect(view.placement().x).toBeCloseTo(390 * 0.2);
    // Moving back moves the pointer, and the view stays where the push left it.
    fire("touchmove", [{ ...finger, x: -5900 }]);
    expect(sent.at(-1)?.x).toBeGreaterThan(0);
    expect(view.placement().x).toBeCloseTo(390 * 0.2);
    // The top row already has room above it, so a push up moves nothing.
    fire("touchmove", [{ ...finger, x: -5900, y: -5000 }]);
    expect(sent.at(-1)?.y).toBe(0);
    expect(view.placement().y).toBeCloseTo(rest.y);
    fire("touchend", [], [{ ...finger, x: -5900, y: -5000 }]);
    view.fit();
    expect(view.placement()).toEqual(rest);
  });

  it("does not slide the view while the pointer is still inside the desktop", () => {
    const { fire, view } = trackpadFixture();
    const rest = view.placement();
    const finger = { id: 1, x: 100, y: 500 };
    fire("touchstart", [finger]);
    fire("touchmove", [{ ...finger, x: 140, y: 470 }]);
    expect(view.placement()).toEqual(rest);
  });

  it("clicks at the pointer after the double-tap window, not under the finger", () => {
    const { sent, tap, types } = trackpadFixture();
    tap({ id: 1, x: 20, y: 700 });
    expect(types()).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(types()).toEqual(["mousemove", "mousedown", "mouseup"]);
    expect(sent[1]?.x).toBeCloseTo(640);
    expect(sent[1]?.y).toBeCloseTo(400);
  });

  it("double-clicks on a double tap", () => {
    const { tap, types } = trackpadFixture();
    tap({ id: 1, x: 100, y: 500 });
    vi.advanceTimersByTime(60);
    tap({ id: 2, x: 100, y: 500 });
    expect(types()).toEqual(["mousemove", "mousedown", "mouseup", "mousedown", "mouseup"]);
  });

  it("right-clicks on a long press", () => {
    const { fire, sent } = trackpadFixture();
    const finger = { id: 1, x: 100, y: 500 };
    fire("touchstart", [finger]);
    vi.advanceTimersByTime(500);
    expect(sent.find((event) => event.type === "mousedown")?.button).toBe(2);
    fire("touchend", [], [finger]);
    vi.advanceTimersByTime(500);
    expect(sent.filter((event) => event.type === "mousedown")).toHaveLength(1);
  });

  it("sends mouse down, moves and up for a drag, with up on the capture overlay", () => {
    const { fire, overlay, sent, startDrag, types } = trackpadFixture();
    startDrag();
    expect(types()).toEqual(["mousemove", "mousedown", "mousemove"]);
    expect(overlay.style.display).toBe("");
    fire("touchmove", [{ id: 2, x: 160, y: 500 }]);
    fire("touchend", [], [{ id: 2, x: 160, y: 500 }]);
    expect(types()).toEqual(["mousemove", "mousedown", "mousemove", "mousemove", "mouseup"]);
    expect(sent.at(-1)?.viaOverlay).toBe(true);
    expect(overlay.style.display).toBe("none");
  });

  it("releases a held button on blur, disconnect and detach", () => {
    const paths: ((fixture: ReturnType<typeof trackpadFixture>) => void)[] = [
      ({ windowTarget }) => windowTarget.fire("blur"),
      ({ removeCanvas, rfb }) => {
        removeCanvas();
        rfb.fire("disconnect");
      },
      ({ trackpad }) => trackpad.detach(),
    ];
    for (const interrupt of paths) {
      const fixture = trackpadFixture();
      fixture.startDrag();
      expect(fixture.overlay.style.display).toBe("");
      interrupt(fixture);
      expect(fixture.types().filter((type) => type === "mouseup")).toHaveLength(1);
      expect(fixture.sent.at(-1)).toMatchObject({ type: "mouseup", viaOverlay: true });
      expect(fixture.overlay.style.display).toBe("none");
    }
  });

  it("releases the capture at the last point when the canvas is already gone", () => {
    const { removeCanvas, rfb, sent, startDrag } = trackpadFixture();
    startDrag();
    const last = sent.at(-1);
    removeCanvas();
    rfb.fire("disconnect");
    expect(sent.at(-1)?.type).toBe("mouseup");
    expect(sent.at(-1)?.x).toBeCloseTo(last?.x ?? -1, 5);
    expect(sent.at(-1)?.y).toBeCloseTo(last?.y ?? -1, 5);
  });

  it("sends nothing on a disconnect with no button held and the canvas gone", () => {
    const { order, removeCanvas, rfb } = trackpadFixture();
    removeCanvas();
    rfb.fire("disconnect");
    expect(order).toEqual([]);
  });

  it("releases a held button on touchcancel and starts clean afterward", () => {
    const { fire, startDrag, tap, types } = trackpadFixture();
    startDrag();
    fire("touchcancel", [], [{ id: 2, x: 130, y: 500 }]);
    expect(types().at(-1)).toBe("mouseup");
    const count = types().length;
    tap({ id: 3, x: 50, y: 500 });
    vi.advanceTimersByTime(200);
    expect(types().slice(count)).toEqual(["mousedown", "mouseup"]);
  });

  it("does not click for a tap that a blur interrupted", () => {
    const { tap, types, windowTarget } = trackpadFixture();
    tap({ id: 1, x: 100, y: 500 });
    windowTarget.fire("blur");
    vi.advanceTimersByTime(500);
    expect(types()).toEqual([]);
  });

  it("maps a click to the same desktop point at any zoom", () => {
    for (const factor of [1, 1.5, 3, 5, 6.5625]) {
      const { sent, tap, view } = trackpadFixture();
      view.zoomAt(factor, 195, 422);
      tap({ id: 1, x: 100, y: 500 });
      vi.advanceTimersByTime(200);
      const down = sent.find((event) => event.type === "mousedown");
      expect(down?.x).toBeCloseTo(640, 5);
      expect(down?.y).toBeCloseTo(400, 5);
    }
  });

  it("keeps sub-pixel accuracy through press, capture-overlay release and wheel", () => {
    const { fire, sent, startDrag, tap, wheels } = trackpadFixture();
    tap({ id: 1, x: 100, y: 500 });
    vi.advanceTimersByTime(200);
    for (const event of sent) {
      expect(event.x).toBeCloseTo(640, 5);
      expect(event.y).toBeCloseTo(400, 5);
    }
    const a = { id: 3, x: 100, y: 500 };
    const b = { id: 4, x: 140, y: 500 };
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, y: 440 },
      { ...b, y: 440 },
    ]);
    fire("touchend", [], [a, b]);
    expect(wheels[0]?.x).toBeCloseTo(640, 5);
    expect(wheels[0]?.y).toBeCloseTo(400, 5);
    sent.length = 0;
    startDrag();
    fire("touchend", [], [{ id: 2, x: 130, y: 500 }]);
    const down = sent.find((event) => event.type === "mousedown");
    const up = sent.find((event) => event.type === "mouseup");
    expect(up?.viaOverlay).toBe(true);
    expect(up?.x).toBeGreaterThan(down?.x ?? 0);
    const last = sent.filter((event) => event.type === "mousemove").at(-1);
    expect(up?.x).toBeCloseTo(last?.x ?? 0, 5);
    expect(up?.y).toBeCloseTo(last?.y ?? 0, 5);
  });

  it("hides noVNC's touch cursor while the trackpad is on", () => {
    const { rootClasses, toggle, trackpad } = trackpadFixture();
    expect(rootClasses.has("remote-trackpad-on")).toBe(true);
    toggle.fire("click");
    expect(rootClasses.has("remote-trackpad-on")).toBe(false);
    toggle.fire("click");
    expect(rootClasses.has("remote-trackpad-on")).toBe(true);
    trackpad.detach();
    expect(rootClasses.has("remote-trackpad-on")).toBe(false);
    const embed = readFileSync(
      path.resolve(import.meta.dirname, "../../computer/embed.html"),
      "utf8",
    );
    expect(embed).toMatch(
      /\.remote-trackpad-on body > canvas\s*\{\s*visibility: hidden !important/,
    );
  });

  it("cancels page touch moves and iOS gesturestart while attached", () => {
    const { documentTarget, trackpad } = trackpadFixture();
    for (const type of ["touchmove", "gesturestart", "gesturechange"]) {
      const event = cancelableEvent();
      documentTarget.fire(type, event);
      expect(event.defaultPrevented).toBe(true);
    }
    trackpad.detach();
    const after = cancelableEvent();
    documentTarget.fire("touchmove", after);
    documentTarget.fire("gesturestart", after);
    expect(after.defaultPrevented).toBe(false);
    expect(documentTarget.listenerCount).toBe(0);
  });

  it("returns to fit and disables zoom in direct touch", () => {
    const { fire, sent, toggle, trackpad, view } = trackpadFixture();
    view.zoomAt(4, 195, 422);
    toggle.fire("click");
    expect(trackpad.isEnabled()).toBe(false);
    expect(view.isZoomed()).toBe(false);
    const start = fire("touchstart", [
      { id: 1, x: 50, y: 300 },
      { id: 2, x: 300, y: 300 },
    ]);
    fire("touchmove", [
      { id: 1, x: 10, y: 300 },
      { id: 2, x: 340, y: 300 },
    ]);
    expect(start.defaultPrevented).toBe(false);
    expect(start.propagationStopped).toBe(false);
    expect(view.isZoomed()).toBe(false);
    expect(sent).toEqual([]);
    toggle.fire("click");
    expect(trackpad.isEnabled()).toBe(true);
  });

  it("does not attach for a view-only session", () => {
    const { documentTarget, fire, order, pointer, rootClasses, stage, toggle, trackpad } =
      trackpadFixture({ viewOnly: true });
    expect(trackpad.isEnabled()).toBe(false);
    trackpad.setEnabled(true);
    expect(trackpad.isEnabled()).toBe(false);
    // Only the view's own scroll guard, which stays until the view detaches.
    expect(stage.listenerCount).toBe(1);
    expect(stage.listeners.get("scroll")?.size).toBe(1);
    expect(documentTarget.listenerCount).toBe(0);
    expect(toggle.hidden).toBe(true);
    expect(pointer.hidden).toBe(true);
    expect(rootClasses.size).toBe(0);
    const start = fire("touchstart", [{ id: 1, x: 100, y: 500 }]);
    expect(start.defaultPrevented).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(order).toEqual([]);
    trackpad.detach();
  });

  it("consumes touches anywhere on the stage so noVNC never sees them", () => {
    const { fire } = trackpadFixture();
    const event = fire("touchstart", [{ id: 1, x: 10, y: 10 }]);
    expect(event.defaultPrevented).toBe(true);
    expect(event.propagationStopped).toBe(true);
  });

  it("ignores a finger held on a control outside the stage", () => {
    const { finger, sent, stage } = trackpadFixture();
    const onControl = { ...finger({ id: 9, x: 380, y: 800 }), target: {} };
    const onStage = { id: 1, x: 100, y: 500 };
    const send = (type: string, active: Point[], changed: Point[]) =>
      stage.fire(
        type,
        cancelableEvent({
          touches: [...active.map(finger), onControl],
          changedTouches: changed.map(finger),
        }),
      );
    send("touchstart", [onStage], [onStage]);
    send("touchmove", [{ ...onStage, x: 130 }], [{ ...onStage, x: 130 }]);
    send("touchend", [], [{ ...onStage, x: 130 }]);
    vi.advanceTimersByTime(500);
    expect(sent.map((event) => event.type)).toEqual(["mousemove"]);
  });

  it("keeps two fingers on the Scroll settings strip out of the gestures", () => {
    const { finger, sent, stage } = trackpadFixture();
    // The strip is in the dock, not on the stage.
    const strip = {};
    const onStrip = [
      { ...finger({ id: 8, x: 60, y: 300 }), target: strip },
      { ...finger({ id: 9, x: 120, y: 300 }), target: strip },
    ];
    const onStage = { id: 1, x: 100, y: 500 };
    const send = (type: string, active: Point[]) =>
      stage.fire(
        type,
        cancelableEvent({ touches: [...active.map(finger), ...onStrip], changedTouches: [] }),
      );
    // With them, a tap on the stage would be a three-finger tap: a middle click.
    send("touchstart", [onStage]);
    send("touchend", []);
    vi.advanceTimersByTime(500);
    const presses = sent.filter((event) => event.type === "mousedown");
    expect(presses.map((event) => event.button)).toEqual([0]);
  });

  it("starts a fresh gesture when a previous touch never reported its end", () => {
    const { fire, pointerClient } = trackpadFixture();
    const lost = { id: 1, x: 100, y: 500 };
    fire("touchstart", [lost]);
    fire("touchmove", [{ ...lost, x: 130 }]);
    const before = pointerClient();
    // No touchend for finger 1. A new finger far away must not make the pointer jump.
    const next = { id: 2, x: 300, y: 200 };
    fire("touchstart", [next]);
    fire("touchmove", [{ ...next, x: 304 }]);
    expect(pointerClient().x).toBeCloseTo(before.x);
    fire("touchmove", [{ ...next, x: 316 }]);
    expect(pointerClient().x - before.x).toBeCloseTo(10 * 1.5);
  });

  it("starts fresh when a lost finger's id is reused by the next finger", () => {
    const { fire, pointerClient } = trackpadFixture();
    const lost = { id: 1, x: 100, y: 500 };
    fire("touchstart", [lost]);
    fire("touchmove", [{ ...lost, x: 130 }]);
    const before = pointerClient();
    const next = { id: 1, x: 300, y: 200 };
    fire("touchstart", [next]);
    fire("touchmove", [{ ...next, x: 301 }]);
    expect(pointerClient().x).toBeCloseTo(before.x);
    expect(pointerClient().y).toBeCloseTo(before.y);
    fire("touchmove", [{ ...next, x: 316 }]);
    expect(pointerClient().x - before.x).toBeCloseTo(10 * 1.5);
  });

  it("releases a drag when its lost finger's id is reused", () => {
    const { fire, overlay, sent, startDrag, types } = trackpadFixture();
    startDrag();
    const next = { id: 2, x: 300, y: 200 };
    fire("touchstart", [next]);
    expect(types().at(-1)).toBe("mouseup");
    expect(overlay.style.display).toBe("none");
    const count = sent.length;
    fire("touchmove", [{ ...next, x: 301 }]);
    expect(sent).toHaveLength(count);
    fire("touchmove", [{ ...next, x: 316 }]);
    expect(types().slice(count)).toEqual(["mousemove"]);
    expect(types().filter((type) => type === "mousedown")).toHaveLength(1);
  });

  it("ignores the fingers left down after one of a pair reuses a lost id", () => {
    const { fire, wheels } = trackpadFixture();
    const a = { id: 1, x: 100, y: 500 };
    const b = { id: 2, x: 140, y: 500 };
    fire("touchstart", [a, b]);
    const reused = { id: 2, x: 300, y: 200 };
    fire("touchstart", [a, reused], [reused]);
    fire("touchmove", [
      { ...a, y: 300 },
      { ...reused, y: 0 },
    ]);
    expect(wheels).toEqual([]);
    fire("touchend", [], [a, reused]);
    const c = { id: 3, x: 100, y: 500 };
    const d = { id: 4, x: 140, y: 500 };
    fire("touchstart", [c, d]);
    fire("touchmove", [
      { ...c, y: 440 },
      { ...d, y: 440 },
    ]);
    expect(wheels).toHaveLength(1);
  });

  it("right-clicks for a fresh batched tap after a lost drag end", () => {
    const { fire, sent } = trackpadFixture();
    const lost = { id: 1, x: 100, y: 500 };
    fire("touchstart", [lost]);
    fire("touchmove", [{ ...lost, x: 130 }]);
    const a = { id: 2, x: 100, y: 500 };
    const b = { id: 3, x: 140, y: 500 };
    fire("touchstart", [a, b]);
    fire("touchend", [b], [a]);
    fire("touchend", [], [b]);
    const downs = sent.filter((event) => event.type === "mousedown");
    expect(downs).toHaveLength(1);
    expect(downs[0]?.button).toBe(2);
  });

  for (const [name, gap] of [
    ["close", 40],
    ["far", 200],
  ] as const) {
    it(`right-clicks on a still two-finger tap with ${name} fingers`, () => {
      const { fire, sent, view } = trackpadFixture();
      const a = { id: 1, x: 100, y: 500 };
      const b = { id: 2, x: 100 + gap, y: 500 };
      fire("touchstart", [a]);
      fire("touchstart", [a, b], [b]);
      fire("touchmove", [a, { ...b, x: b.x + 2 }]);
      fire("touchend", [a], [b]);
      fire("touchend", [], [a]);
      const downs = sent.filter((event) => event.type === "mousedown");
      expect(downs).toHaveLength(1);
      expect(downs[0]?.button).toBe(2);
      expect(view.isZoomed()).toBe(false);
    });
  }

  it("scrolls with close fingers, one 50 px vertical wheel event per step", () => {
    const { fire, sent, wheels } = trackpadFixture();
    const a = { id: 1, x: 100, y: 500 };
    const b = { id: 2, x: 140, y: 500 };
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, y: 380 },
      { ...b, y: 380 },
    ]);
    expect(wheels.map((wheel) => wheel.deltaY)).toEqual([50, 50]);
    expect(wheels.every((wheel) => wheel.deltaX === 0)).toBe(true);
    // The 20 px left over counts toward the next step.
    fire("touchmove", [
      { ...a, y: 350 },
      { ...b, y: 350 },
    ]);
    expect(wheels.map((wheel) => wheel.deltaY)).toEqual([50, 50, 50]);
    expect(sent.filter((event) => event.type === "mousedown")).toHaveLength(0);
    expect(wheels[0]?.x).toBeCloseTo(640);
    expect(wheels[0]?.y).toBeCloseTo(400);
  });

  it("scrolls up for fingers moving down", () => {
    const { fire, wheels } = trackpadFixture();
    const a = { id: 1, x: 100, y: 300 };
    const b = { id: 2, x: 140, y: 300 };
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, y: 360 },
      { ...b, y: 360 },
    ]);
    expect(wheels.map((wheel) => wheel.deltaY)).toEqual([-50]);
  });

  it("follows the gesture settings it is given, as each gesture lands", () => {
    const settings: GestureSettings = { mode: "three", gapPx: 80 };
    const { fire, view, wheels } = trackpadFixture({ gestureSettings: () => settings });
    const a = { id: 1, x: 100, y: 500 };
    const b = { id: 2, x: 140, y: 500 };
    const swipeUp = () => {
      fire("touchstart", [a, b]);
      fire("touchmove", [
        { ...a, y: 380 },
        { ...b, y: 380 },
      ]);
      fire(
        "touchend",
        [],
        [
          { ...a, y: 380 },
          { ...b, y: 380 },
        ],
      );
    };
    const before = view.placement().y;
    swipeUp();
    expect(wheels).toEqual([]);
    expect(view.placement().y).toBeLessThan(before);
    settings.mode = "gap";
    swipeUp();
    expect(wheels.map((wheel) => wheel.deltaY)).toEqual([50, 50]);
  });

  it("sends horizontal scroll as Shift around vertical wheel steps", () => {
    const { fire, order, wheels } = trackpadFixture();
    const a = { id: 1, x: 200, y: 500 };
    const b = { id: 2, x: 240, y: 500 };
    fire("touchstart", [a, b]);
    // Fingers moving left scroll right, which is wheel down.
    fire("touchmove", [
      { ...a, x: 140 },
      { ...b, x: 180 },
    ]);
    expect(wheels.every((wheel) => wheel.deltaX === 0)).toBe(true);
    expect(order.filter((entry) => !entry.startsWith("mouse"))).toEqual([
      `key:${0xffe1}:ShiftLeft:true`,
      "wheel:50",
      `key:${0xffe1}:ShiftLeft:false`,
    ]);
    order.length = 0;
    fire("touchmove", [
      { ...a, x: 260 },
      { ...b, x: 300 },
    ]);
    expect(order.filter((entry) => entry.startsWith("wheel"))).toEqual(["wheel:-50", "wheel:-50"]);
  });

  it("leaves a Shift held on a hardware keyboard down through a sideways scroll", () => {
    const { fire, keyDownList, order } = trackpadFixture();
    keyDownList.ShiftLeft = 0xffe1;
    const a = { id: 1, x: 200, y: 500 };
    const b = { id: 2, x: 240, y: 500 };
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, x: 140 },
      { ...b, x: 180 },
    ]);
    expect(order.filter((entry) => !entry.startsWith("mouse"))).toEqual(["wheel:50"]);
  });

  it("routes the Shift wrap through the modifiers hook", () => {
    const holds: ({ shift?: boolean } | undefined)[] = [];
    const { fire, order } = trackpadFixture({
      modifiers: (fn, hold) => {
        holds.push(hold);
        fn();
      },
    });
    const a = { id: 1, x: 200, y: 500 };
    const b = { id: 2, x: 240, y: 500 };
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, x: 140 },
      { ...b, x: 180 },
    ]);
    expect(holds).toEqual([{ shift: true }]);
    expect(order.some((entry) => entry.startsWith("key:"))).toBe(false);
  });

  it("wraps clicks and vertical wheel in the modifiers hook", () => {
    const holds: ({ shift?: boolean } | undefined)[] = [];
    const inside: string[] = [];
    let order: string[] = [];
    const fixture = trackpadFixture({
      modifiers: (fn, hold) => {
        holds.push(hold);
        const start = order.length;
        fn();
        inside.push(...order.slice(start));
      },
    });
    order = fixture.order;
    fixture.tap({ id: 1, x: 100, y: 500 });
    vi.advanceTimersByTime(200);
    const a = { id: 2, x: 100, y: 500 };
    const b = { id: 3, x: 140, y: 500 };
    fixture.fire("touchstart", [a, b]);
    fixture.fire("touchmove", [
      { ...a, y: 440 },
      { ...b, y: 440 },
    ]);
    expect(inside).toEqual(["mousedown", "mouseup", "wheel:50"]);
    expect(holds).toEqual([undefined, undefined]);
  });

  it("can be turned back on with a two-finger gesture after fingers were held", () => {
    const { fire, toggle, wheels } = trackpadFixture();
    const held = { id: 1, x: 100, y: 500 };
    fire("touchstart", [held]);
    toggle.fire("click");
    toggle.fire("click");
    const a = { id: 2, x: 100, y: 500 };
    const b = { id: 3, x: 140, y: 500 };
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, y: 440 },
      { ...b, y: 440 },
    ]);
    expect(wheels).toHaveLength(1);
  });

  it("zooms and pans with far fingers without sending input", () => {
    const { fire, order, view } = trackpadFixture();
    const a = { id: 1, x: 80, y: 400 };
    const b = { id: 2, x: 300, y: 400 };
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, x: 40 },
      { ...b, x: 340 },
    ]);
    expect(view.isZoomed()).toBe(true);
    const client = view.toDesktop(195, 400);
    fire("touchmove", [
      { ...a, x: 10, y: 400 },
      { ...b, x: 310, y: 400 },
    ]);
    expect(view.toDesktop(195, 400).x).toBeGreaterThan(client.x);
    expect(order).toEqual([]);
  });

  it("pinches below fit and back out past it, keeping the point under the fingers", () => {
    const { fire, order, view } = trackpadFixture();
    const fit = view.placement().fit;
    const a = { id: 1, x: 80, y: 400 };
    const b = { id: 2, x: 300, y: 400 };
    const under = () => {
      const placed = view.placement();
      return { x: (190 - placed.x) / placed.scale, y: (400 - placed.y) / placed.scale };
    };
    const before = under();
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, x: 100 },
      { ...b, x: 280 },
    ]);
    fire("touchmove", [
      { ...a, x: 120 },
      { ...b, x: 260 },
    ]);
    // The zoom trails the spread by 12 px: 220 down to 152.
    expect(view.placement().scale).toBeCloseTo((fit * 152) / 220);
    expect(view.isZoomed()).toBe(true);
    expect(under().x).toBeCloseTo(before.x);
    expect(under().y).toBeCloseTo(before.y);
    fire("touchmove", [
      { ...a, x: 40 },
      { ...b, x: 340 },
    ]);
    expect(view.placement().scale).toBeCloseTo((fit * 288) / 220);
    expect(under().x).toBeCloseTo(before.x);
    expect(under().y).toBeCloseTo(before.y);
    expect(order).toEqual([]);
  });

  it("keeps the mode the first motion chose when the fingers then change distance", () => {
    const { fire, view, wheels } = trackpadFixture();
    const a = { id: 1, x: 150, y: 500 };
    const b = { id: 2, x: 190, y: 500 };
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, y: 440 },
      { ...b, y: 440 },
    ]);
    fire("touchmove", [
      { ...a, x: 20, y: 400 },
      { ...b, x: 340, y: 400 },
    ]);
    expect(view.isZoomed()).toBe(false);
    expect(wheels.length).toBeGreaterThan(0);
  });

  it("zooms close fingers that spread from the start", () => {
    const { fire, view, wheels } = trackpadFixture();
    const a = { id: 1, x: 150, y: 500 };
    const b = { id: 2, x: 190, y: 500 };
    fire("touchstart", [a, b]);
    fire("touchmove", [
      { ...a, x: 20 },
      { ...b, x: 320 },
    ]);
    expect(view.isZoomed()).toBe(true);
    expect(wheels).toEqual([]);
  });

  it("keeps the pointer on the stage when a pan would carry it away", () => {
    const { fire, order, pointerClient, view } = trackpadFixture();
    view.zoomAt(6.5625, 195, 422);
    const a = { id: 1, x: 40, y: 400 };
    const b = { id: 2, x: 340, y: 400 };
    fire("touchstart", [a, b]);
    for (let step = 1; step <= 12; step += 1) {
      fire("touchmove", [
        { ...a, x: 40 - step * 40 },
        { ...b, x: 340 - step * 40 },
      ]);
    }
    expect(pointerClient().x).toBeGreaterThanOrEqual(0);
    expect(pointerClient().x).toBeLessThanOrEqual(390);
    expect(order).toEqual([]);
  });

  it("follows the pointer while zoomed", () => {
    const { fire, pointerClient, view } = trackpadFixture();
    view.zoomAt(6.5625, 195, 422);
    const finger = { id: 1, x: 20, y: 500 };
    fire("touchstart", [finger]);
    for (let x = 40; x <= 380; x += 20) fire("touchmove", [{ ...finger, x }]);
    expect(pointerClient().x).toBeLessThanOrEqual(390 - 32 + 0.001);
  });

  it("keeps the pointer visible when the keyboard opens", () => {
    const { fire, pointerClient, resizeStage, view } = trackpadFixture();
    view.zoomAt(6.5625, 195, 422);
    const finger = { id: 1, x: 100, y: 200 };
    fire("touchstart", [finger]);
    fire("touchmove", [{ ...finger, y: 500 }]);
    fire("touchend", [], [{ ...finger, y: 500 }]);
    expect(pointerClient().y).toBeGreaterThan(450);
    resizeStage(390, 450);
    expect(pointerClient().y).toBeLessThanOrEqual(450 - 32 + 0.001);
  });

  it("redraws the pointer when the view changes, without sending input", () => {
    const { order, pointerClient, view } = trackpadFixture();
    view.zoomAt(3, 100, 300);
    const expected = view.toClient(640, 400);
    expect(pointerClient().x).toBeCloseTo(expected.x);
    expect(pointerClient().y).toBeCloseTo(expected.y);
    expect(order).toEqual([]);
  });

  it("keeps the pointer on the remote mouse after noVNC's focus scrolls the stage", () => {
    const { canvas, fire, pointerClient, sent, stage, tap, view } = trackpadFixture();
    // The pointer to the desktop's top-left corner, the way to the browser's tab strip.
    const finger = { id: 1, x: 100, y: 500 };
    fire("touchstart", [finger]);
    fire("touchmove", [{ ...finger, x: -5000, y: -5000 }]);
    fire("touchend", [], [{ ...finger, x: -5000, y: -5000 }]);
    vi.advanceTimersByTime(500);
    const corner = pointerClient();
    // All the way in, 2 CSS px per desktop px, so the desktop runs past the stage's bottom.
    view.zoomAt(6.5625, corner.x, corner.y);
    // Zoomed, with the desktop's top edge 58 px below the stage's top.
    view.panBy(0, 58 - view.placement().y);
    expect(view.placement().y).toBeCloseTo(58);
    tap({ id: 2, x: 200, y: 400 });
    vi.advanceTimersByTime(500);
    expect(sent.some((event) => event.type === "mousedown")).toBe(true);
    expect(stage.scrollTop).toBe(0);
    expect(stage.scrollLeft).toBe(0);
    const next = { id: 3, x: 200, y: 400 };
    fire("touchstart", [next]);
    fire("touchmove", [{ ...next, x: 230, y: 430 }]);
    fire("touchend", [], [{ ...next, x: 230, y: 430 }]);
    const last = sent.at(-1);
    const box = canvas.getBoundingClientRect();
    const { scale } = view.placement();
    // Where the remote mouse shows on the phone: noVNC's point drawn on the canvas as it is now.
    const remote = { x: box.left + (last?.x ?? 0) * scale, y: box.top + (last?.y ?? 0) * scale };
    expect(Math.abs(pointerClient().x - remote.x)).toBeLessThan(1.01);
    expect(Math.abs(pointerClient().y - remote.y)).toBeLessThan(1.01);
  });

  it("puts back any other scroll of the stage, so the view stays where it measures", () => {
    const { pointerClient, stage, view } = trackpadFixture();
    view.zoomAt(6.5625, 195, 422);
    const drawn = pointerClient();
    stage.scrollLeft = 12;
    stage.scrollTop = 58;
    stage.fire("scroll");
    expect(stage.scrollLeft).toBe(0);
    expect(stage.scrollTop).toBe(0);
    expect(pointerClient()).toEqual(drawn);
  });

  for (const type of ["scroll", "resize"]) {
    it(`redraws the pointer when the stage moves, on a visual viewport ${type}`, () => {
      const { moveStage, order, pointerClient, sent, tap, view, windowTarget } = trackpadFixture();
      const before = pointerClient();
      moveStage(60);
      windowTarget.visualViewport.fire(type);
      expect(pointerClient().y).toBeCloseTo(before.y + 60);
      expect(pointerClient().y).toBeCloseTo(view.toClient(640, 400).y);
      expect(order).toEqual([]);
      tap({ id: 1, x: 100, y: 500 });
      vi.advanceTimersByTime(200);
      const down = sent.find((event) => event.type === "mousedown");
      expect(down?.x).toBeCloseTo(640, 5);
      expect(down?.y).toBeCloseTo(400, 5);
    });
  }

  it("stops following the visual viewport on detach", () => {
    const { moveStage, pointer, trackpad, windowTarget } = trackpadFixture();
    trackpad.detach();
    const drawn = pointer.style.transform;
    moveStage(60);
    windowTarget.visualViewport.fire("scroll");
    expect(pointer.style.transform).toBe(drawn);
    expect(windowTarget.visualViewport.listenerCount).toBe(0);
  });

  it("reports where the pointer is, so the dock can zoom around it", () => {
    const { pointerClient, trackpad } = trackpadFixture();
    expect(trackpad.pointerClient()).toEqual(pointerClient());
  });

  it("has no pointer to report before the desktop has a size", () => {
    const { trackpad } = trackpadFixture({ connected: false });
    expect(trackpad.pointerClient()).toBeNull();
  });

  it("tells subscribers when it turns on or off, including for a real mouse", () => {
    const { stage, toggle, trackpad } = trackpadFixture();
    const listener = vi.fn();
    const stop = trackpad.subscribe(listener);
    toggle.fire("click");
    expect(listener).toHaveBeenCalledTimes(1);
    toggle.fire("click");
    stage.fire("mousemove", { isTrusted: true, movementX: 4, movementY: 2 });
    expect(listener).toHaveBeenCalledTimes(3);
    stop();
    toggle.fire("click");
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("hands control to a real mouse, but not to a still browser move", () => {
    const { stage, trackpad } = trackpadFixture();
    stage.fire("mousemove", { isTrusted: true, movementX: 0, movementY: 0 });
    stage.fire("mousemove", { isTrusted: false, movementX: 4, movementY: 2 });
    expect(trackpad.isEnabled()).toBe(true);
    stage.fire("mousemove", { isTrusted: true, movementX: 4, movementY: 2 });
    expect(trackpad.isEnabled()).toBe(false);
  });

  it("locks the view only for a chosen direct touch, not for a mouse taking over", () => {
    const { stage, toggle, trackpad, view } = trackpadFixture();
    const mode = () => [trackpad.isEnabled(), trackpad.isDirectTouch(), view.isZoomed()];
    const mouseMove = { isTrusted: true, movementX: 4, movementY: 2 };
    view.zoomAt(2, 195, 422);
    stage.fire("mousemove", mouseMove);
    expect(mode()).toEqual([false, false, true]);
    const listener = vi.fn();
    trackpad.subscribe(listener);
    trackpad.setEnabled(false);
    expect(mode()).toEqual([false, true, false]);
    expect(listener).toHaveBeenCalledOnce();
    stage.fire("mousemove", mouseMove);
    expect(trackpad.isDirectTouch()).toBe(true);
    toggle.fire("click");
    expect(mode()).toEqual([true, false, false]);
  });

  it("labels the toggle for what it will do", () => {
    const { toggle, toggleAttributes } = trackpadFixture();
    expect(toggle.hidden).toBe(false);
    expect(toggleAttributes.get("aria-label")).toBe("Use direct touch");
    toggle.fire("click");
    expect(toggleAttributes.get("aria-label")).toBe("Use trackpad");
  });

  it("stops everything on detach and makes the handle a no-op", () => {
    const { documentTarget, fire, order, pointer, stage, tap, trackpad } = trackpadFixture();
    tap({ id: 1, x: 100, y: 500 });
    trackpad.detach();
    vi.advanceTimersByTime(1000);
    expect(order).toEqual([]);
    expect(pointer.hidden).toBe(true);
    // Only the view's own scroll guard, which stays until the view detaches.
    expect(stage.listenerCount).toBe(1);
    expect(stage.listeners.get("scroll")?.size).toBe(1);
    expect(documentTarget.listenerCount).toBe(0);
    trackpad.setEnabled(true);
    expect(trackpad.isEnabled()).toBe(false);
    trackpad.detach();
    fire("touchstart", [{ id: 2, x: 100, y: 500 }]);
    expect(order).toEqual([]);
  });

  it("ships in the computer image", () => {
    const root = path.resolve(import.meta.dirname, "../../computer");
    expect(readFileSync(path.join(root, "Dockerfile"), "utf8")).toMatch(
      /COPY --chmod=644 remote-trackpad\.js \/usr\/share\/novnc\/remote-trackpad\.js/,
    );
    expect(readFileSync(path.join(root, "start.sh"), "utf8")).toMatch(
      /"\$NOVNC_ROOT\/remote-trackpad\.js"/,
    );
    expect(COMPUTER_IMAGE_CONTEXT_FILES).toContain("remote-trackpad.js");
    const embed = readFileSync(path.join(root, "embed.html"), "utf8");
    expect(embed).toMatch(/attachRemoteTrackpad/);
    expect(embed).toMatch(/<div id="stage">\s*<div id="screen"><\/div>\s*<\/div>/);
    expect(embed).toMatch(
      /name="viewport"\s+content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover"/,
    );
  });
});
