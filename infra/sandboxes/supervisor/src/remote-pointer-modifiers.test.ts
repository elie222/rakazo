import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRemoteKeys } from "../../computer/remote-keys.js";
import { attachRemoteTrackpad } from "../../computer/remote-trackpad.js";

type Point = { id: number; x: number; y: number };
type Listener = (event: never) => void;

const PAST_BOUNCE_MS = 60;

/** An event target that runs listeners in the order they were added, as a window does. */
class Hub {
  entries: { type: string; listener: Listener }[] = [];
  addEventListener(type: string, listener: Listener) {
    this.entries.push({ type, listener });
  }
  removeEventListener(type: string, listener: Listener) {
    this.entries = this.entries.filter(
      (entry) => entry.type !== type || entry.listener !== listener,
    );
  }
  fire(type: string, event: unknown = {}) {
    for (const { type: listened, listener } of [...this.entries]) {
      if (listened === type) listener(event as never);
    }
  }
}

class FakeInputEvent {
  type: string;
  button: number;
  buttons: number;
  deltaY: number;
  constructor(type: string, init: { button?: number; buttons?: number; deltaY?: number }) {
    this.type = type;
    this.button = init.button ?? 0;
    this.buttons = init.buttons ?? 0;
    this.deltaY = init.deltaY ?? 0;
  }
}

/** The real keys and trackpad, attached in the order the embed page attaches them. */
function pointerFixture() {
  const order: string[] = [];
  // Each press as button/buttons.
  const presses: string[] = [];
  const canvas = {
    width: 1280,
    height: 800,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    dispatchEvent(event: FakeInputEvent) {
      order.push(event.type === "wheel" ? `wheel:${event.deltaY}` : event.type);
      if (event.type === "mousedown") presses.push(`${event.button}/${event.buttons}`);
      return true;
    },
  };
  const stage = Object.assign(new Hub(), {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    contains: (target: unknown) => target === canvas,
  });
  // noVNC's own keyboard on its canvas, which sends a hardware key straight to the computer.
  const keyDownList: Record<string, number> = {};
  const rfb = Object.assign(new Hub(), {
    viewOnly: false,
    _keyboard: { _keyDownList: keyDownList },
    sendKey: (_keysym: number, code?: string, down?: boolean) => {
      order.push(`${code}:${down ? "down" : "up"}`);
    },
  });
  const windowTarget = new Hub();
  const documentTarget = Object.assign(new Hub(), {
    defaultView: windowTarget,
    body: {},
    documentElement: { classList: { toggle() {}, remove() {} } },
    getElementById: () => null,
  });
  const view = {
    placement: () => ({ scale: 1, fit: 1 }),
    isZoomed: () => false,
    toClient: (x: number, y: number) => ({ x, y }),
    toDesktop: (x: number, y: number) => ({ x, y }),
    keepVisible() {},
    pushPastEdge() {},
    zoomAt() {},
    panBy() {},
    fit() {},
    visibleBox: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
  } as unknown as Parameters<typeof attachRemoteTrackpad>[1]["view"];
  const toggle = Object.assign(new Hub(), {
    hidden: true,
    setAttribute() {},
    classList: { toggle() {} },
  });

  const keys = createRemoteKeys(rfb);
  // As the page does: leaving the frame keeps the held toggles.
  windowTarget.addEventListener("blur", () => keys.releaseAll({ keepHeld: true }));
  rfb.addEventListener("disconnect", keys.releaseAll);
  const trackpad = attachRemoteTrackpad(rfb, {
    toggle,
    stage,
    surface: { querySelector: () => canvas },
    view,
    documentTarget,
    modifiers: keys.withPointerModifiers,
    holdModifiers: keys.holdPointerModifiers,
    scrollModifiers: keys.startPointerGesture,
  });

  const finger = ({ id, x, y }: Point) => ({
    identifier: id,
    clientX: x,
    clientY: y,
    target: canvas,
  });
  const fire = (type: string, active: Point[], changed: Point[] = active) => {
    stage.fire(type, {
      cancelable: true,
      preventDefault() {},
      stopPropagation() {},
      touches: active.map(finger),
      changedTouches: changed.map(finger),
    });
  };
  const tap = (point: Point) => {
    fire("touchstart", [point]);
    fire("touchend", [], [point]);
  };
  const dragPoint = { id: 2, x: 100, y: 500 };
  const startDrag = () => {
    tap({ id: 1, x: 100, y: 500 });
    vi.advanceTimersByTime(PAST_BOUNCE_MS);
    fire("touchstart", [dragPoint]);
    fire("touchmove", [{ ...dragPoint, x: 130 }]);
  };
  const scrollFingers: [Point, Point] = [
    { id: 3, x: 200, y: 500 },
    { id: 4, x: 240, y: 500 },
  ];
  const moveFingers = (dx: number, dy: number): Point[] =>
    scrollFingers.map((point) => ({ ...point, x: point.x + dx, y: point.y + dy }));
  const holdOnKeyboard = (code: string, keysym: number) => {
    keyDownList[code] = keysym;
    rfb.sendKey(keysym, code, true);
  };
  return {
    dragPoint,
    fire,
    holdOnKeyboard,
    keys,
    moveFingers,
    order,
    presses,
    rfb,
    scrollFingers,
    startDrag,
    tap,
    toggle,
    trackpad,
    windowTarget,
  };
}

const keysOnly = (order: string[]) => order.filter((entry) => /:(down|up)$/.test(entry));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("MouseEvent", FakeInputEvent);
  vi.stubGlobal("WheelEvent", FakeInputEvent);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("modifiers on a drag", () => {
  it("holds a held Ctrl down from before mousedown until after mouseup", () => {
    const { dragPoint, fire, keys, order, startDrag } = pointerFixture();
    keys.toggleModifier("Control");
    startDrag();
    fire("touchmove", [{ ...dragPoint, x: 160 }]);
    fire("touchend", [], [{ ...dragPoint, x: 160 }]);
    expect(order).toEqual([
      "mousemove",
      "ControlLeft:down",
      "mousedown",
      "mousemove",
      "mousemove",
      "mouseup",
      "ControlLeft:up",
    ]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it.each([
    [
      "touchcancel",
      (f: ReturnType<typeof pointerFixture>) => f.fire("touchcancel", [], [f.dragPoint]),
    ],
    [
      "a second finger close by",
      (f: ReturnType<typeof pointerFixture>) =>
        f.fire("touchstart", [f.dragPoint, { id: 8, x: 140, y: 500 }], [{ id: 8, x: 140, y: 500 }]),
    ],
    ["turning the trackpad off", (f: ReturnType<typeof pointerFixture>) => f.toggle.fire("click")],
    ["detach", (f: ReturnType<typeof pointerFixture>) => f.trackpad.detach()],
    ["window blur", (f: ReturnType<typeof pointerFixture>) => f.windowTarget.fire("blur")],
  ])("sends mouseup before lifting Ctrl on %s", (_name, end) => {
    const fixture = pointerFixture();
    fixture.keys.toggleModifier("Control");
    fixture.startDrag();
    fixture.order.length = 0;
    end(fixture);
    expect(fixture.order.filter((entry) => entry !== "mousemove")).toEqual([
      "mouseup",
      "ControlLeft:up",
    ]);
  });

  it("leaves nothing held when releaseAll runs during a drag", () => {
    const { dragPoint, fire, keys, order, startDrag } = pointerFixture();
    keys.toggleModifier("Control");
    startDrag();
    order.length = 0;
    keys.releaseAll();
    expect(order).toEqual(["mouseup", "ControlLeft:up"]);
    order.length = 0;
    fire("touchmove", [{ ...dragPoint, x: 170 }]);
    fire("touchend", [], [{ ...dragPoint, x: 170 }]);
    vi.advanceTimersByTime(1000);
    expect(order).toEqual([]);
    expect(keys.modifierHeld("Control")).toBe(false);
  });

  it("drops on disconnect before lifting Ctrl, with the keys' listener added first", () => {
    const { keys, order, rfb, startDrag } = pointerFixture();
    keys.toggleModifier("Control");
    startDrag();
    order.length = 0;
    rfb.fire("disconnect");
    expect(order).toEqual(["mouseup", "ControlLeft:up"]);
  });
});

describe("modifiers on a scroll gesture", () => {
  it("applies a held Ctrl to every step, and keeps it held when the fingers lift", () => {
    const { fire, keys, moveFingers, order, scrollFingers } = pointerFixture();
    keys.toggleModifier("Control");
    fire("touchstart", scrollFingers);
    fire("touchmove", moveFingers(0, -60));
    fire("touchmove", moveFingers(0, -120));
    fire("touchmove", moveFingers(0, -180));
    fire("touchend", [], moveFingers(0, -180));
    expect(order.filter((entry) => entry !== "mousemove")).toEqual([
      "ControlLeft:down",
      "wheel:50",
      "ControlLeft:up",
      "ControlLeft:down",
      "wheel:50",
      "ControlLeft:up",
      "ControlLeft:down",
      "wheel:50",
      "ControlLeft:up",
    ]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("keeps a held Shift after a sideways scroll", () => {
    const { fire, keys, moveFingers, scrollFingers } = pointerFixture();
    keys.toggleModifier("Shift");
    fire("touchstart", scrollFingers);
    fire("touchmove", moveFingers(-60, 0));
    fire("touchend", [], moveFingers(-60, 0));
    expect(keys.modifierHeld("Shift")).toBe(true);
  });

  it("sends no modifier when two fingers rest without scrolling a step", () => {
    const { fire, keys, moveFingers, order, scrollFingers } = pointerFixture();
    keys.toggleModifier("Control");
    fire("touchstart", scrollFingers);
    fire("touchmove", moveFingers(0, -20));
    fire("touchend", [], moveFingers(0, -20));
    expect(keysOnly(order)).toEqual([]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });
});

describe("modifiers the person holds on a hardware keyboard", () => {
  it("leaves a Shift held on the keyboard down through a sideways scroll", () => {
    const { fire, holdOnKeyboard, moveFingers, order, scrollFingers } = pointerFixture();
    holdOnKeyboard("ShiftLeft", 0xffe1);
    order.length = 0;
    fire("touchstart", scrollFingers);
    fire("touchmove", moveFingers(-60, 0));
    fire("touchend", [], moveFingers(-60, 0));
    expect(order.filter((entry) => entry !== "mousemove")).toEqual(["wheel:50"]);
  });

  it("leaves a Ctrl held on the keyboard down around a click with Ctrl held in Keys", () => {
    const { holdOnKeyboard, keys, order, tap } = pointerFixture();
    keys.toggleModifier("Control");
    holdOnKeyboard("ControlLeft", 0xffe3);
    order.length = 0;
    tap({ id: 1, x: 100, y: 500 });
    vi.advanceTimersByTime(1000);
    expect(order).toEqual(["mousemove", "mousedown", "mouseup"]);
  });

  it("does not lift a Ctrl the person still holds on the keyboard when a drag ends", () => {
    const { dragPoint, fire, holdOnKeyboard, keys, order, startDrag } = pointerFixture();
    keys.toggleModifier("Control");
    startDrag();
    holdOnKeyboard("ControlLeft", 0xffe3);
    order.length = 0;
    fire("touchend", [], [{ ...dragPoint, x: 130 }]);
    expect(order.filter((entry) => entry !== "mousemove")).toEqual(["mouseup"]);
  });

  it("leaves a Ctrl held through the phone keyboard's input down when a drag ends", () => {
    const { dragPoint, fire, keys, order, startDrag } = pointerFixture();
    keys.toggleModifier("Control");
    startDrag();
    // The hidden input's noVNC keyboard routes a hardware key through the keys.
    keys.keyEvent(0xffe3, "ControlLeft", true);
    order.length = 0;
    fire("touchend", [], [{ ...dragPoint, x: 130 }]);
    expect(order.filter((entry) => entry !== "mousemove")).toEqual(["mouseup"]);
    keys.keyEvent(0xffe3, "ControlLeft", false);
    expect(keysOnly(order)).toEqual(["ControlLeft:up"]);
  });
});

describe("modifiers on three fingers", () => {
  const trio = [
    { id: 5, x: 200, y: 500 },
    { id: 6, x: 260, y: 500 },
    { id: 7, x: 320, y: 500 },
  ];
  const moved = (dy: number) => trio.map((point) => ({ ...point, y: point.y + dy }));
  const land = (fire: ReturnType<typeof pointerFixture>["fire"]) => {
    for (let count = 1; count <= 3; count += 1) {
      fire("touchstart", trio.slice(0, count), [trio[count - 1] as Point]);
    }
  };

  it("middle-clicks at the pointer on a three-finger tap, with a held Ctrl around it", () => {
    const { fire, keys, order, presses } = pointerFixture();
    keys.toggleModifier("Control");
    land(fire);
    fire("touchend", trio.slice(0, 2), [trio[2] as Point]);
    fire("touchend", trio.slice(0, 1), [trio[1] as Point]);
    fire("touchend", [], [trio[0] as Point]);
    vi.advanceTimersByTime(1000);
    expect(order).toEqual([
      "mousemove",
      "ControlLeft:down",
      "mousedown",
      "mouseup",
      "ControlLeft:up",
    ]);
    expect(presses).toEqual(["1/4"]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("scrolls with three fingers, with a held Ctrl on every step", () => {
    const { fire, keys, order } = pointerFixture();
    keys.toggleModifier("Control");
    land(fire);
    fire("touchmove", moved(-60));
    fire("touchmove", moved(-120));
    fire("touchend", [], moved(-120));
    expect(order.filter((entry) => entry !== "mousemove")).toEqual([
      "ControlLeft:down",
      "wheel:50",
      "ControlLeft:up",
      "ControlLeft:down",
      "wheel:50",
      "ControlLeft:up",
    ]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });
});
