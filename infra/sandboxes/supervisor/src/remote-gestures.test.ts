import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GestureEvent,
  GestureRecognizer,
  GestureSettings,
} from "../../computer/remote-gestures.js";
import { createGestureRecognizer, GESTURE } from "../../computer/remote-gestures.js";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-image-files.js";

const LEFT_CLICK = { type: "click", button: 0, count: 1 };
const DOUBLE_CLICK = { type: "click", button: 0, count: 2 };
const RIGHT_CLICK = { type: "click", button: 2, count: 1 };
const PAST_BOUNCE_MS = 60;

const finger = (x: number, y: number, id = 1) => ({ id, x, y });

const MIDDLE_CLICK = { type: "click", button: 1, count: 1 };

function recognizer(zoomRatio = 1, settings?: () => GestureSettings) {
  const events: GestureEvent[] = [];
  const gestures = createGestureRecognizer({
    zoomRatio: () => zoomRatio,
    emit: (event) => events.push(event),
    ...(settings ? { settings } : {}),
  });
  return { events, gestures };
}

type Point = ReturnType<typeof finger>;
type Trio = [Point, Point, Point];

/** Lands three fingers one after another, 60 px apart in a row. */
function landThree(gestures: GestureRecognizer): Trio {
  const fingers: Trio = [finger(100, 400), finger(160, 400, 2), finger(220, 400, 3)];
  gestures.touchStart(fingers.slice(0, 1));
  gestures.touchStart(fingers.slice(0, 2));
  gestures.touchStart(fingers);
  return fingers;
}

const moveAll = (fingers: Trio, dx: number, dy: number): Trio => [
  { ...fingers[0], x: fingers[0].x + dx, y: fingers[0].y + dy },
  { ...fingers[1], x: fingers[1].x + dx, y: fingers[1].y + dy },
  { ...fingers[2], x: fingers[2].x + dx, y: fingers[2].y + dy },
];

function tap(gestures: GestureRecognizer) {
  gestures.touchStart([finger(100, 100)]);
  gestures.touchEnd([]);
}

function startDrag(gestures: GestureRecognizer) {
  tap(gestures);
  vi.advanceTimersByTime(PAST_BOUNCE_MS);
  gestures.touchStart([finger(100, 100)]);
  gestures.touchMove([finger(120, 100)]);
}

/** Lands a second finger `apart` px to the right of the first. */
function landTwo(gestures: GestureRecognizer, apart: number) {
  gestures.touchStart([finger(100, 300)]);
  gestures.touchStart([finger(100, 300), finger(100 + apart, 300, 2)]);
}

function liftAll(gestures: GestureRecognizer, remaining: ReturnType<typeof finger>) {
  gestures.touchEnd([remaining]);
  gestures.touchEnd([]);
}

describe("createGestureRecognizer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds a tap for 200 ms, then left-clicks", () => {
    const { events, gestures } = recognizer();
    tap(gestures);
    vi.advanceTimersByTime(199);
    expect(events).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(events).toEqual([LEFT_CLICK]);
  });

  it("sends one double click for two quick taps", () => {
    const { events, gestures } = recognizer();
    tap(gestures);
    vi.advanceTimersByTime(150);
    tap(gestures);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([DOUBLE_CLICK]);
  });

  it("ignores movement inside the 6 px dead zone", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 100)]);
    gestures.touchMove([finger(106, 100)]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(200);
    expect(events).toEqual([LEFT_CLICK]);
  });

  it("moves only by the distance past the dead zone, then by each finger move", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 100)]);
    gestures.touchMove([finger(110, 100)]);
    gestures.touchMove([finger(110, 104)]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([
      { type: "move", dx: 6, dy: 0 },
      { type: "move", dx: 0, dy: 6 },
    ]);
  });

  it("eases the move gain from 1.5 at fit to 1 at twice fit, and keeps 1.5 below fit", () => {
    const gains = [0.5, 1, 1.5, 2, 3].map((ratio) => {
      const { events, gestures } = recognizer(ratio);
      gestures.touchStart([finger(0, 0)]);
      gestures.touchMove([finger(10, 0)]);
      gestures.touchMove([finger(20, 0)]);
      return events.at(-1);
    });
    expect(gains).toEqual([
      { type: "move", dx: 15, dy: 0 },
      { type: "move", dx: 15, dy: 0 },
      { type: "move", dx: 12.5, dy: 0 },
      { type: "move", dx: 10, dy: 0 },
      { type: "move", dx: 10, dy: 0 },
    ]);
  });

  it("right-clicks after a still 500 ms press and sends no click on lift", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 100)]);
    vi.advanceTimersByTime(499);
    expect(events).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(events).toEqual([RIGHT_CLICK]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([RIGHT_CLICK]);
  });

  it("right-clicks on a two-finger tap at either distance", () => {
    for (const apart of [GESTURE.TWO_FINGER_GAP_PX - 40, GESTURE.TWO_FINGER_GAP_PX + 40]) {
      const { events, gestures } = recognizer();
      landTwo(gestures, apart);
      liftAll(gestures, finger(100, 300));
      vi.advanceTimersByTime(1000);
      expect(events).toEqual([RIGHT_CLICK]);
    }
  });

  it("sends no second right click when a finger joins a long press", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 300)]);
    vi.advanceTimersByTime(500);
    gestures.touchStart([finger(100, 300), finger(140, 300, 2)]);
    liftAll(gestures, finger(100, 300));
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([RIGHT_CLICK]);
  });

  it("drags on double tap, hold and move, and ends on lift", () => {
    const { events, gestures } = recognizer();
    startDrag(gestures);
    gestures.touchMove([finger(130, 100)]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([
      { type: "dragStart" },
      { type: "move", dx: 21, dy: 0 },
      { type: "move", dx: 15, dy: 0 },
      { type: "dragEnd" },
    ]);
  });

  it.each([120, 144, 200])(
    "pans fingers that landed %i px apart and move together, without zooming",
    (apart) => {
      const { events, gestures } = recognizer();
      landTwo(gestures, apart);
      gestures.touchMove([finger(100, 280), finger(100 + apart, 280, 2)]);
      expect(events).toEqual([
        { type: "view", factor: 1, focusX: 100 + apart / 2, focusY: 300, dx: 0, dy: -20 },
      ]);
    },
  );

  // Close fingers land anywhere under the default gap for a scroll, and a pinch can start there.
  it.each([40, 60, 72, 100, 119])("scrolls fingers %i px apart that move together", (apart) => {
    const { events, gestures } = recognizer();
    landTwo(gestures, apart);
    gestures.touchMove([finger(101, 240), finger(99 + apart, 240, 2)]);
    expect(events).toEqual([{ type: "scroll", stepsX: 0, stepsY: 1 }]);
  });

  it.each([40, 60, 119, 120, 143, 200])("zooms fingers %i px apart that spread", (apart) => {
    const { events, gestures } = recognizer();
    landTwo(gestures, apart);
    gestures.touchMove([finger(90, 300), finger(110 + apart, 300, 2)]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "view", dx: 0, dy: 0 });
    expect((events[0] as { factor: number }).factor).toBeGreaterThan(1);
  });

  it.each([40, 200])("zooms out fingers %i px apart that pinch together", (apart) => {
    const { events, gestures } = recognizer();
    landTwo(gestures, apart);
    gestures.touchMove([finger(110, 300), finger(90 + apart, 300, 2)]);
    expect(events).toHaveLength(1);
    expect((events[0] as { factor: number }).factor).toBeLessThan(1);
  });

  it("zooms close fingers when only one of them moves away", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 60);
    gestures.touchMove([finger(100, 300), finger(180, 300, 2)]);
    expect(events).toEqual([]);
    gestures.touchMove([finger(100, 300), finger(200, 300, 2)]);
    expect(events.map((event) => event.type)).toEqual(["view"]);
  });

  it("scrolls when one finger starts a frame before the other along their line", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(200, 400)]);
    gestures.touchStart([finger(200, 400), finger(270, 400, 2)]);
    gestures.touchMove([finger(182, 400), finger(270, 400, 2)]);
    expect(events).toEqual([]);
    gestures.touchMove([finger(140, 400), finger(220, 400, 2)]);
    gestures.touchMove([finger(100, 400), finger(170, 400, 2)]);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.type === "scroll")).toBe(true);
  });

  // A sideways swipe with the fingers side by side changes their distance by the head start.
  it.each([
    [8, 1],
    [10, 1],
    [16, 1],
    [24, 1],
    [4, 2],
    [8, 2],
    [12, 2],
  ])(
    "scrolls a sideways swipe at %i px a frame whose second finger starts %i frames late",
    (speed, late) => {
      const { events, gestures } = recognizer();
      landTwo(gestures, 60);
      for (let frame = 1; frame * speed <= 240; frame += 1) {
        const lead = frame * speed;
        const trail = Math.max(0, frame - late) * speed;
        gestures.touchMove([finger(100 - lead, 300), finger(160 - trail, 300, 2)]);
      }
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((event) => event.type === "scroll" && event.stepsX > 0)).toBe(true);
    },
  );

  it("waits for a second finger that has just started the same way as the first", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 60);
    gestures.touchMove([finger(85, 300), finger(160, 300, 2)]);
    gestures.touchMove([finger(70, 300), finger(155, 300, 2)]);
    expect(events).toEqual([]);
    gestures.touchMove([finger(55, 300), finger(140, 300, 2)]);
    gestures.touchMove([finger(0, 300), finger(85, 300, 2)]);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.type === "scroll")).toBe(true);
  });

  it("keeps scrolling when one finger lags behind the other mid-scroll", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 50);
    gestures.touchMove([finger(100, 260), finger(150, 260, 2)]);
    for (const y of [220, 180, 140, 100]) {
      gestures.touchMove([finger(100, 260), finger(150, y, 2)]);
    }
    gestures.touchMove([finger(100, 120), finger(150, 60, 2)]);
    expect(events.length).toBeGreaterThan(1);
    expect(events.every((event) => event.type === "scroll")).toBe(true);
  });

  it.each([
    [24, 8],
    [30, 10],
    [36, 10],
  ])("zooms an uneven pinch where the fingers move %i and %i px the same way", (fast, slow) => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 60);
    gestures.touchMove([finger(100 + slow, 300), finger(160 + fast, 300, 2)]);
    expect(events.map((event) => event.type)).toEqual(["view"]);
  });

  it("decides by the motion when one finger lands well before the other", () => {
    const together = recognizer();
    together.gestures.touchStart([finger(100, 300)]);
    vi.advanceTimersByTime(150);
    together.gestures.touchStart([finger(103, 300), finger(160, 300, 2)]);
    together.gestures.touchMove([finger(103, 240), finger(160, 240, 2)]);
    vi.advanceTimersByTime(1000);
    expect(together.events).toEqual([{ type: "scroll", stepsX: 0, stepsY: 1 }]);

    const apart = recognizer();
    apart.gestures.touchStart([finger(100, 300)]);
    vi.advanceTimersByTime(150);
    apart.gestures.touchStart([finger(103, 300), finger(160, 300, 2)]);
    apart.gestures.touchMove([finger(83, 300), finger(180, 300, 2)]);
    vi.advanceTimersByTime(1000);
    expect(apart.events.map((event) => event.type)).toEqual(["view"]);
  });

  it("classifies a finger joining a move by where it landed", () => {
    const close = recognizer();
    close.gestures.touchStart([finger(100, 500)]);
    close.gestures.touchMove([finger(100, 480)]);
    close.events.length = 0;
    close.gestures.touchStart([finger(100, 480), finger(160, 480, 2)]);
    for (const y of [460, 440, 420, 400, 380, 360]) {
      close.gestures.touchMove([finger(100, y), finger(160, y, 2)]);
    }
    expect(close.events.filter((event) => event.type === "view")).toEqual([]);
    expect(close.events.some((event) => event.type === "scroll")).toBe(true);

    const far = recognizer();
    far.gestures.touchStart([finger(100, 500)]);
    far.gestures.touchMove([finger(100, 480)]);
    far.events.length = 0;
    far.gestures.touchStart([finger(100, 480), finger(260, 480, 2)]);
    for (const y of [460, 440, 420, 400, 380, 360]) {
      far.gestures.touchMove([finger(100, y), finger(260, y, 2)]);
    }
    expect(far.events.filter((event) => event.type === "scroll")).toEqual([]);
    expect(far.events.some((event) => event.type === "view")).toBe(true);
  });

  it("sends nothing for close fingers until the motion is clear", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 60);
    gestures.touchMove([finger(106, 304), finger(166, 304, 2)]);
    expect(events).toEqual([]);
    gestures.touchEnd([finger(106, 304)]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([]);
  });

  it("keeps the mode the motion chose when the fingers then change distance", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 60);
    gestures.touchMove([finger(100, 240), finger(160, 240, 2)]);
    gestures.touchMove([finger(40, 190), finger(260, 190, 2)]);
    expect(events.every((event) => event.type === "scroll")).toBe(true);
  });

  it("keeps the chosen mode when fingers change distance", () => {
    const close = recognizer();
    landTwo(close.gestures, 40);
    close.gestures.touchMove([finger(100, 240), finger(140, 240, 2)]);
    close.gestures.touchMove([finger(0, 240), finger(300, 240, 2)]);
    liftAll(close.gestures, finger(0, 240));
    expect(close.events.map((event) => event.type)).toEqual(["scroll", "scrollEnd"]);

    const far = recognizer();
    landTwo(far.gestures, 200);
    far.gestures.touchMove([finger(190, 300), finger(210, 300, 2)]);
    liftAll(far.gestures, finger(190, 300));
    expect(far.events.map((event) => event.type)).toEqual(["view"]);
  });

  it("ignores a new finger that reuses the id of one that lifted", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 200);
    gestures.touchMove([finger(100, 310), finger(300, 310, 2)]);
    events.length = 0;
    gestures.touchEnd([finger(100, 310)]);
    gestures.touchStart([finger(100, 310), finger(20, 700, 2)]);
    gestures.touchMove([finger(100, 310), finger(25, 700, 2)]);
    expect(events).toEqual([]);
  });

  it("emits one scroll step per 50 px and keeps the remainder", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 40);
    gestures.touchMove([finger(100, 180), finger(140, 180, 2)]);
    expect(events).toEqual([{ type: "scroll", stepsX: 0, stepsY: 2 }]);
    gestures.touchMove([finger(100, 151), finger(140, 151, 2)]);
    expect(events).toHaveLength(1);
    gestures.touchMove([finger(100, 150), finger(140, 150, 2)]);
    expect(events.at(-1)).toEqual({ type: "scroll", stepsX: 0, stepsY: 1 });
  });

  it("ends a scroll once, when the first of its fingers lifts", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 40);
    gestures.touchMove([finger(100, 240), finger(140, 240, 2)]);
    events.length = 0;
    gestures.touchEnd([finger(100, 240)]);
    expect(events).toEqual([{ type: "scrollEnd" }]);
    gestures.touchEnd([]);
    expect(events).toEqual([{ type: "scrollEnd" }]);
  });

  it("ends a scroll once when the touch is cancelled", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 40);
    gestures.touchMove([finger(100, 240), finger(140, 240, 2)]);
    events.length = 0;
    gestures.cancel();
    gestures.cancel();
    gestures.touchEnd([]);
    expect(events).toEqual([{ type: "scrollEnd" }]);
  });

  it("sends no scroll end when the fingers never moved a full step", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 40);
    gestures.touchMove([finger(100, 280), finger(140, 280, 2)]);
    liftAll(gestures, finger(100, 280));
    expect(events).toEqual([]);
  });

  it("ends a drag once when the touch is cancelled", () => {
    const { events, gestures } = recognizer();
    startDrag(gestures);
    events.length = 0;
    gestures.cancel();
    gestures.cancel();
    gestures.touchEnd([]);
    expect(events).toEqual([{ type: "dragEnd" }]);

    events.length = 0;
    tap(gestures);
    vi.advanceTimersByTime(200);
    expect(events).toEqual([LEFT_CLICK]);
  });

  it("sends no right click when a finger that moved before a cancel joins another", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 100)]);
    gestures.touchMove([finger(150, 100)]);
    events.length = 0;
    gestures.cancel();
    gestures.touchStart([finger(150, 100), finger(190, 100, 2)]);
    liftAll(gestures, finger(150, 100));
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([]);

    tap(gestures);
    vi.advanceTimersByTime(200);
    expect(events).toEqual([LEFT_CLICK]);
  });

  it("sends no right click when a finger lands after a drag was cancelled", () => {
    const { events, gestures } = recognizer();
    startDrag(gestures);
    events.length = 0;
    gestures.cancel();
    gestures.touchStart([finger(120, 100), finger(160, 100, 2)]);
    liftAll(gestures, finger(120, 100));
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([{ type: "dragEnd" }]);

    events.length = 0;
    tap(gestures);
    vi.advanceTimersByTime(200);
    expect(events).toEqual([LEFT_CLICK]);
  });

  it("ignores every finger held through a cancel until all have lifted", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 200);
    gestures.cancel();
    gestures.touchMove([finger(100, 400), finger(300, 400, 2)]);
    gestures.touchEnd([finger(100, 400)]);
    gestures.touchMove([finger(100, 500)]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([]);

    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([]);
  });

  it("accepts a new tap when the cancelled fingers never reported a lift", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 100)]);
    gestures.cancel();
    tap(gestures);
    vi.advanceTimersByTime(200);
    expect(events).toEqual([LEFT_CLICK]);
  });

  it("accepts a two-finger tap once a cancel is followed by an empty touch list", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 100)]);
    gestures.cancel();
    gestures.touchEnd([]);
    gestures.touchStart([finger(100, 300), finger(140, 300, 2)]);
    liftAll(gestures, finger(100, 300));
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([RIGHT_CLICK]);
  });

  it("does not wait for a lift when a cancel arrives with no finger down", () => {
    const { events, gestures } = recognizer();
    tap(gestures);
    gestures.cancel();
    gestures.touchStart([finger(100, 300), finger(140, 300, 2)]);
    liftAll(gestures, finger(100, 300));
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([RIGHT_CLICK]);
  });

  it("ends a drag once when a second finger lands", () => {
    const { events, gestures } = recognizer();
    startDrag(gestures);
    events.length = 0;
    gestures.touchStart([finger(120, 100), finger(160, 100, 2)]);
    liftAll(gestures, finger(120, 100));
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([{ type: "dragEnd" }]);
  });

  it("sends no click when a second finger lands during the tap window", () => {
    const { events, gestures } = recognizer();
    tap(gestures);
    gestures.touchStart([finger(100, 100)]);
    gestures.touchStart([finger(100, 100), finger(140, 100, 2)]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([]);
  });

  it("Z01: a two-finger pan does not change zoom", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 200);
    [203, 197, 205, 196, 202, 199].forEach((spread, index) => {
      const y = 320 + index * 20;
      gestures.touchMove([finger(100, y), finger(100 + spread, y, 2)]);
    });
    const views = events.filter((event) => event.type === "view");
    expect(views.length).toBeGreaterThan(0);
    expect(views.every((event) => event.factor === 1)).toBe(true);
  });

  it("Z01: a deliberate spread still zooms, without a jump at the deadband", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 200);
    gestures.touchMove([finger(100, 300), finger(320, 300, 2)]);
    expect(events.at(-1)).toMatchObject({ type: "view", factor: (220 - 12) / 200 });
    gestures.touchMove([finger(100, 300), finger(340, 300, 2)]);
    expect(events.at(-1)).toMatchObject({ type: "view", factor: 228 / 208 });
  });

  it("Z02: a resting second finger does not start zoom", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 300)]);
    gestures.touchMove([finger(120, 300)]);
    events.length = 0;
    const palm = finger(340, 700, 2);
    gestures.touchStart([finger(120, 300), palm]);
    gestures.touchMove([finger(140, 300), palm]);
    vi.advanceTimersByTime(3000);
    gestures.touchMove([finger(160, 300), { ...palm, x: 342 }]);
    expect(events.map((event) => event.type)).toEqual(["move", "move"]);
    expect(events.at(-1)).toMatchObject({ dx: 30, dy: 0 });
  });

  it("Z02: a tap beside a resting finger sends nothing", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 300)]);
    gestures.touchMove([finger(120, 300)]);
    const palm = finger(340, 700, 2);
    gestures.touchStart([finger(120, 300), palm]);
    gestures.touchEnd([palm]);
    events.length = 0;
    gestures.touchMove([{ ...palm, x: 345 }]);
    gestures.touchStart([palm, finger(200, 200, 3)]);
    gestures.touchEnd([palm]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([]);

    tap(gestures);
    vi.advanceTimersByTime(200);
    expect(events).toEqual([LEFT_CLICK]);
  });

  it("Z02: a second finger that really moves still starts the view", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 300)]);
    gestures.touchMove([finger(120, 300)]);
    events.length = 0;
    const second = finger(340, 300, 2);
    gestures.touchStart([finger(120, 300), second]);
    gestures.touchMove([finger(120, 300), { ...second, x: 380 }]);
    expect(events).toEqual([]);
    gestures.touchMove([finger(120, 300), { ...second, x: 420 }]);
    expect(events.map((event) => event.type)).toEqual(["view"]);
  });

  it("Z02: a far pair ignores one finger's small nudge, and that is no longer a tap", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 200);
    gestures.touchMove([finger(110, 300), finger(300, 300, 2)]);
    expect(events).toEqual([]);
    liftAll(gestures, finger(110, 300));
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([]);
  });

  it("Z02: two fingers rested past the long press are not a tap", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 200);
    vi.advanceTimersByTime(GESTURE.LONG_PRESS_MS);
    liftAll(gestures, finger(100, 300));
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([]);
  });

  it("S01: scroll locks to the dominant axis", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 40);
    for (let step = 1; step <= 4; step += 1) {
      const y = 300 - step * 40;
      gestures.touchMove([finger(100 + step * 8, y), finger(140 + step * 8, y, 2)]);
    }
    const scrolls = events.filter((event) => event.type === "scroll");
    expect(scrolls.every((event) => event.stepsX === 0)).toBe(true);
    expect(scrolls.reduce((total, event) => total + event.stepsY, 0)).toBe(3);
  });

  it("S01: a deliberate diagonal scrolls both ways", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 40);
    gestures.touchMove([finger(40, 240), finger(80, 240, 2)]);
    expect(events).toEqual([{ type: "scroll", stepsX: 1, stepsY: 1 }]);
  });

  it("P06: a second tap within 40 ms is one click", () => {
    for (const gap of [5, 20, 30]) {
      const { events, gestures } = recognizer();
      tap(gestures);
      vi.advanceTimersByTime(gap);
      tap(gestures);
      vi.advanceTimersByTime(1000);
      expect(events).toEqual([LEFT_CLICK]);
    }
  });

  it("P06: a normal double tap 120 ms apart still double-clicks", () => {
    const { events, gestures } = recognizer();
    tap(gestures);
    vi.advanceTimersByTime(120);
    tap(gestures);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([DOUBLE_CLICK]);
  });

  it("P06: a bounce right after a double tap adds no click", () => {
    const { events, gestures } = recognizer();
    tap(gestures);
    vi.advanceTimersByTime(120);
    tap(gestures);
    vi.advanceTimersByTime(10);
    tap(gestures);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([DOUBLE_CLICK]);
  });

  /** One natural 300 CSS px swipe, in desktop pixels. */
  function swipeDesktopPx(zoomRatio: number, scale: number) {
    const { events, gestures } = recognizer(zoomRatio);
    gestures.touchStart([finger(20, 400)]);
    for (let x = 40; x <= 320; x += 20) {
      vi.advanceTimersByTime(16);
      gestures.touchMove([finger(x, 400)]);
    }
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    const css = events.reduce((total, event) => total + (event.type === "move" ? event.dx : 0), 0);
    return css / scale;
  }

  it("P16: crosses the desktop in 2 swipes at fit and 4 at 2x, with 1 px slow precision", () => {
    const fit = 390 / 1280;
    expect(Math.ceil(1280 / swipeDesktopPx(1, fit))).toBeLessThanOrEqual(2);
    expect(Math.ceil(1280 / swipeDesktopPx(2 / fit, 2))).toBeLessThanOrEqual(4);

    const { events, gestures } = recognizer(2 / fit);
    gestures.touchStart([finger(100, 400)]);
    vi.advanceTimersByTime(100);
    gestures.touchMove([finger(107, 400)]);
    events.length = 0;
    for (let x = 108; x < 120; x += 1) {
      vi.advanceTimersByTime(50);
      gestures.touchMove([finger(x, 400)]);
    }
    expect(events).toHaveLength(12);
    for (const event of events) {
      expect(event.type === "move" ? event.dx / 2 : 0).toBeLessThanOrEqual(1);
    }
  });

  it("P16: acceleration adds nothing at fit", () => {
    const { events, gestures } = recognizer(1);
    gestures.touchStart([finger(0, 0)]);
    gestures.touchMove([finger(10, 0)]);
    vi.advanceTimersByTime(16);
    gestures.touchMove([finger(40, 0)]);
    expect(events.at(-1)).toEqual({ type: "move", dx: 30 * 1.5, dy: 0 });
  });

  it("P02: duplicate ends and an end then a cancel release a drag once", () => {
    const { events, gestures } = recognizer();
    startDrag(gestures);
    events.length = 0;
    gestures.touchEnd([]);
    gestures.touchEnd([]);
    gestures.cancel();
    expect(events).toEqual([{ type: "dragEnd" }]);
  });

  it("P02: an unknown touch id during a view gesture changes nothing", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 200);
    gestures.touchMove([finger(100, 320), finger(300, 320, 2)]);
    events.length = 0;
    expect(() => gestures.touchMove([finger(100, 400), finger(50, 50, 9)])).not.toThrow();
    expect(events).toEqual([]);
  });

  it("P02: a finger that never ended does not capture the next one", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 100)]);
    gestures.touchStart([finger(200, 200, 5)]);
    gestures.touchMove([finger(216, 200, 5)]);
    expect(events).toEqual([{ type: "move", dx: 15, dy: 0 }]);
  });

  it("P02: one finger listed twice is never counted as two", () => {
    const { events, gestures } = recognizer();
    gestures.touchStart([finger(100, 100), finger(100, 100)]);
    gestures.touchMove([finger(116, 100), finger(116, 100)]);
    expect(events).toEqual([{ type: "move", dx: 15, dy: 0 }]);
  });

  it("reads the gap at each landing, so a change applies from the next gesture", () => {
    const settings: GestureSettings = { mode: "gap", gapPx: GESTURE.TWO_FINGER_GAP_PX };
    const { events, gestures } = recognizer(1, () => settings);
    landTwo(gestures, 140);
    settings.gapPx = 160;
    gestures.touchMove([finger(100, 240), finger(240, 240, 2)]);
    liftAll(gestures, finger(100, 240));
    expect(events.map((event) => event.type)).toEqual(["view"]);

    events.length = 0;
    landTwo(gestures, 140);
    gestures.touchMove([finger(100, 240), finger(240, 240, 2)]);
    liftAll(gestures, finger(100, 240));
    expect(events.map((event) => event.type)).toEqual(["scroll", "scrollEnd"]);

    events.length = 0;
    settings.gapPx = 40;
    landTwo(gestures, 60);
    gestures.touchMove([finger(100, 240), finger(160, 240, 2)]);
    expect(events.map((event) => event.type)).toEqual(["view"]);
  });

  it("scrolls with a finger joining a move inside a wider gap", () => {
    const { events, gestures } = recognizer(1, () => ({ mode: "gap", gapPx: 160 }));
    gestures.touchStart([finger(100, 500)]);
    gestures.touchMove([finger(100, 480)]);
    events.length = 0;
    gestures.touchStart([finger(100, 480), finger(220, 480, 2)]);
    gestures.touchMove([finger(100, 460), finger(220, 460, 2)]);
    expect(events).toEqual([]);
    gestures.touchMove([finger(100, 420), finger(220, 420, 2)]);
    expect(events).toEqual([{ type: "scroll", stepsX: 0, stepsY: 1 }]);
  });

  describe("with close fingers not pinching", () => {
    const noClosePinch = () =>
      ({ mode: "gap", gapPx: GESTURE.TWO_FINGER_GAP_PX, closePinch: false }) as const;

    // Each also moves up 60 px, so a scroll sends a step. With the setting on, all three zoom.
    it.each([
      ["spread", [finger(80, 240), finger(180, 240, 2)]],
      ["pinch", [finger(120, 240), finger(140, 240, 2)]],
      ["move one finger away", [finger(100, 300), finger(240, 180, 2)]],
    ])("scrolls close fingers that %s, and never zooms", (_name, moved) => {
      const { events, gestures } = recognizer(1, noClosePinch);
      landTwo(gestures, 60);
      gestures.touchMove(moved);
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((event) => event.type === "scroll")).toBe(true);

      const on = recognizer();
      landTwo(on.gestures, 60);
      on.gestures.touchMove(moved);
      expect(on.events.map((event) => event.type)).toEqual(["view"]);
    });

    it("still zooms fingers that land beyond the gap", () => {
      const { events, gestures } = recognizer(1, noClosePinch);
      landTwo(gestures, GESTURE.TWO_FINGER_GAP_PX + 20);
      gestures.touchMove([finger(80, 300), finger(260, 300, 2)]);
      expect(events).toHaveLength(1);
      expect((events[0] as { factor: number }).factor).toBeGreaterThan(1);
    });

    it("still right-clicks on a two-finger tap", () => {
      const { events, gestures } = recognizer(1, noClosePinch);
      landTwo(gestures, 60);
      liftAll(gestures, finger(100, 300));
      expect(events).toEqual([RIGHT_CLICK]);
    });

    it("leaves two fingers to the view when three fingers scroll", () => {
      const { events, gestures } = recognizer(1, () => ({ ...noClosePinch(), mode: "three" }));
      landTwo(gestures, 40);
      gestures.touchMove([finger(80, 300), finger(160, 300, 2)]);
      expect(events).toHaveLength(1);
      expect((events[0] as { factor: number }).factor).toBeGreaterThan(1);
    });
  });

  it("lets close fingers pinch when the setting is left out or on", () => {
    for (const settings of [
      { mode: "gap", gapPx: GESTURE.TWO_FINGER_GAP_PX },
      { mode: "gap", gapPx: GESTURE.TWO_FINGER_GAP_PX, closePinch: true },
    ] as const) {
      const { events, gestures } = recognizer(1, () => settings);
      landTwo(gestures, 60);
      gestures.touchMove([finger(80, 300), finger(180, 300, 2)]);
      expect(events.map((event) => event.type)).toEqual(["view"]);
    }
  });

  describe("with three-finger scrolling", () => {
    const threeMode = () => ({ mode: "three", gapPx: GESTURE.TWO_FINGER_GAP_PX }) as const;

    it.each([20, 40, 79, 120])("pans two fingers %i px apart that move together", (apart) => {
      const { events, gestures } = recognizer(1, threeMode);
      landTwo(gestures, apart);
      gestures.touchMove([finger(100, 240), finger(100 + apart, 240, 2)]);
      gestures.touchMove([finger(100, 120), finger(100 + apart, 120, 2)]);
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((event) => event.type === "view" && event.factor === 1)).toBe(true);
    });

    it("zooms two close fingers that spread", () => {
      const { events, gestures } = recognizer(1, threeMode);
      landTwo(gestures, 40);
      gestures.touchMove([finger(80, 300), finger(160, 300, 2)]);
      expect(events).toHaveLength(1);
      expect((events[0] as { factor: number }).factor).toBeGreaterThan(1);
    });

    it("lets a close finger joining a move rest, since two fingers only move the view", () => {
      const { events, gestures } = recognizer(1, threeMode);
      gestures.touchStart([finger(100, 300)]);
      gestures.touchMove([finger(120, 300)]);
      events.length = 0;
      const palm = finger(160, 300, 2);
      gestures.touchStart([finger(120, 300), palm]);
      gestures.touchMove([finger(150, 300), palm]);
      expect(events.map((event) => event.type)).toEqual(["move"]);
    });

    it("still scrolls with three fingers", () => {
      const { events, gestures } = recognizer(1, threeMode);
      const fingers = landThree(gestures);
      gestures.touchMove(moveAll(fingers, 0, -60));
      expect(events).toEqual([{ type: "scroll", stepsX: 0, stepsY: 1 }]);
    });
  });

  it("scrolls by the centre of three fingers moving together, then ends once", () => {
    const { events, gestures } = recognizer();
    const fingers = landThree(gestures);
    gestures.touchMove(moveAll(fingers, 0, -4));
    expect(events).toEqual([]);
    gestures.touchMove(moveAll(fingers, 0, -60));
    gestures.touchMove(moveAll(fingers, 0, -130));
    expect(events).toEqual([
      { type: "scroll", stepsX: 0, stepsY: 1 },
      { type: "scroll", stepsX: 0, stepsY: 1 },
    ]);
    // Only their centre counts, so one finger moving back takes back part of the scroll.
    const [a, b, c] = moveAll(fingers, 0, -130);
    gestures.touchMove([a, b, { ...c, y: c.y + 150 }]);
    expect(events).toHaveLength(2);
    gestures.touchEnd([a, b]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events.slice(2)).toEqual([{ type: "scrollEnd" }]);
  });

  it("locks a three-finger scroll to its main axis", () => {
    const { events, gestures } = recognizer();
    const fingers = landThree(gestures);
    for (let step = 1; step <= 4; step += 1) {
      gestures.touchMove(moveAll(fingers, -step * 40, step * 8));
    }
    const scrolls = events.filter((event) => event.type === "scroll");
    expect(scrolls.every((event) => event.stepsY === 0)).toBe(true);
    expect(scrolls.reduce((total, event) => total + event.stepsX, 0)).toBe(3);
  });

  it("scrolls three fingers that landed together", () => {
    const { events, gestures } = recognizer();
    const fingers: Trio = [finger(100, 400), finger(180, 400, 2), finger(260, 400, 3)];
    gestures.touchStart(fingers);
    gestures.touchMove(moveAll(fingers, 0, 60));
    expect(events).toEqual([{ type: "scroll", stepsX: 0, stepsY: -1 }]);
  });

  it("middle-clicks on a three-finger tap, whichever finger lifts first", () => {
    const { events, gestures } = recognizer();
    const fingers = landThree(gestures);
    gestures.touchEnd([fingers[0], fingers[2]]);
    gestures.touchEnd([fingers[2]]);
    gestures.touchEnd([]);
    expect(events).toEqual([MIDDLE_CLICK]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([MIDDLE_CLICK]);
  });

  it("sends no click for three fingers that moved or rested too long", () => {
    const moved = recognizer();
    const fingers = landThree(moved.gestures);
    moved.gestures.touchMove(moveAll(fingers, 10, 0));
    moved.gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(moved.events).toEqual([]);

    const rested = recognizer();
    landThree(rested.gestures);
    vi.advanceTimersByTime(GESTURE.LONG_PRESS_MS);
    rested.gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(rested.events).toEqual([]);
  });

  it("sends no middle click when a fourth finger lands", () => {
    const { events, gestures } = recognizer();
    const fingers = landThree(gestures);
    gestures.touchStart([...fingers, finger(280, 400, 4)]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([]);
  });

  it("keeps a two-finger scroll going, without a jump, when a third finger lands", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 40);
    gestures.touchMove([finger(100, 240), finger(140, 240, 2)]);
    expect(events).toEqual([{ type: "scroll", stepsX: 0, stepsY: 1 }]);
    const third = finger(400, 700, 3);
    gestures.touchStart([finger(100, 240), finger(140, 240, 2), third]);
    gestures.touchMove([finger(100, 230), finger(140, 230, 2), { ...third, y: 400 }]);
    expect(events).toHaveLength(1);
    gestures.touchMove([finger(100, 190), finger(140, 190, 2), { ...third, y: 400 }]);
    expect(events.at(-1)).toEqual({ type: "scroll", stepsX: 0, stepsY: 1 });
    gestures.touchEnd([finger(140, 190, 2), third]);
    gestures.touchEnd([third]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events.map((event) => event.type)).toEqual(["scroll", "scroll", "scrollEnd"]);

    events.length = 0;
    tap(gestures);
    vi.advanceTimersByTime(200);
    expect(events).toEqual([LEFT_CLICK]);
  });

  it("keeps a two-finger pan steady when a third finger lands", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 200);
    gestures.touchMove([finger(100, 280), finger(300, 280, 2)]);
    events.length = 0;
    const third = finger(200, 600, 3);
    gestures.touchStart([finger(100, 280), finger(300, 280, 2), third]);
    gestures.touchMove([finger(100, 270), finger(300, 270, 2), { ...third, y: 500 }]);
    expect(events).toEqual([{ type: "view", factor: 1, focusX: 200, focusY: 280, dx: 0, dy: -10 }]);
  });

  it("goes on as two fingers when a third grazes the screen before they move", () => {
    const { events, gestures } = recognizer();
    landTwo(gestures, 60);
    gestures.touchMove([finger(100, 297), finger(160, 297, 2)]);
    const thumb = finger(300, 600, 3);
    gestures.touchStart([finger(100, 297), finger(160, 297, 2), thumb]);
    gestures.touchEnd([finger(100, 297), finger(160, 297, 2)]);
    gestures.touchMove([finger(100, 197), finger(160, 197, 2)]);
    gestures.touchEnd([finger(160, 197, 2)]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([{ type: "scroll", stepsX: 0, stepsY: 2 }, { type: "scrollEnd" }]);

    // Fingers far apart still only move the view, and lifting all three still is a tap of three.
    const far = recognizer();
    landTwo(far.gestures, 200);
    far.gestures.touchStart([finger(100, 300), finger(300, 300, 2), thumb]);
    far.gestures.touchEnd([finger(100, 300), finger(300, 300, 2)]);
    far.gestures.touchMove([finger(100, 260), finger(300, 260, 2)]);
    expect(far.events.map((event) => event.type)).toEqual(["view"]);
    const tapped = recognizer();
    landTwo(tapped.gestures, 60);
    tapped.gestures.touchStart([finger(100, 300), finger(160, 300, 2), thumb]);
    tapped.gestures.touchEnd([finger(100, 300), finger(160, 300, 2)]);
    liftAll(tapped.gestures, finger(100, 300));
    expect(tapped.events).toEqual([MIDDLE_CLICK]);
  });

  it.each([
    ["three", 60],
    ["gap", 160],
  ] as const)("scrolls three fingers that land beside a resting one in %s mode", (mode, apart) => {
    const { events, gestures } = recognizer(1, () => ({ mode, gapPx: GESTURE.TWO_FINGER_GAP_PX }));
    gestures.touchStart([finger(100, 300)]);
    gestures.touchMove([finger(120, 300)]);
    const rest = finger(120 + apart, 300, 2);
    gestures.touchStart([finger(120, 300), rest]);
    const fingers: Trio = [finger(120, 300), rest, finger(120 + apart / 2, 300, 3)];
    gestures.touchStart(fingers);
    gestures.touchMove(moveAll(fingers, 0, -60));
    gestures.touchMove(moveAll(fingers, 0, -120));
    gestures.touchEnd([]);
    expect(events.map((event) => event.type)).toEqual(["move", "scroll", "scroll", "scrollEnd"]);
  });

  it("ends a drag once when two more fingers land, and holds nothing after", () => {
    const { events, gestures } = recognizer();
    startDrag(gestures);
    events.length = 0;
    gestures.touchStart([finger(120, 100), finger(160, 100, 2)]);
    gestures.touchStart([finger(120, 100), finger(160, 100, 2), finger(200, 100, 3)]);
    gestures.touchMove([finger(120, 40), finger(160, 40, 2), finger(200, 40, 3)]);
    gestures.touchEnd([]);
    vi.advanceTimersByTime(1000);
    expect(events).toEqual([
      { type: "dragEnd" },
      { type: "scroll", stepsX: 0, stepsY: 1 },
      { type: "scrollEnd" },
    ]);
  });

  it("ships in the computer image", () => {
    const root = path.resolve(import.meta.dirname, "../../computer");
    expect(readFileSync(path.join(root, "Dockerfile"), "utf8")).toMatch(
      /COPY --chmod=644 remote-gestures\.js \/usr\/share\/novnc\/remote-gestures\.js/,
    );
    expect(readFileSync(path.join(root, "start.sh"), "utf8")).toMatch(
      /"\$NOVNC_ROOT\/remote-gestures\.js"/,
    );
    expect(COMPUTER_IMAGE_CONTEXT_FILES).toContain("remote-gestures.js");
  });
});
