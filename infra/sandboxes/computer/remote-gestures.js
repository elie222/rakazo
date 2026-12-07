// Turns the fingers on the screen into trackpad gestures. It knows nothing about the page or
// noVNC: the caller passes every active touch and acts on the events it gets back.

export const GESTURE = Object.freeze({
  DEAD_ZONE_PX: 6,
  DOUBLE_TAP_MS: 200,
  // A touch this soon after a tap's lift is the screen bouncing, not a new tap.
  TAP_BOUNCE_MS: 40,
  LONG_PRESS_MS: 500,
  // The default gap. Two fingers that change distance zoom wherever they land, unless the setting
  // for close fingers to pinch is off. Moving together, fingers that landed closer than the gap
  // scroll, and fingers further apart move the view.
  TWO_FINGER_GAP_PX: 120,
  // Both fingers moving this far show their direction.
  TWO_FINGER_DECIDE_PX: 8,
  // How aligned two moving fingers must be (cosine of their angle) to count as moving together.
  SAME_DIRECTION: 0.5,
  // One finger travelling this far while the other stays is anchored, not just landing first.
  ANCHORED_PINCH_PX: 28,
  // An anchored finger pinches when the spread changes by at least this share of its travel.
  PINCH_SHARE: 0.5,
  // A finger that starts after the other, the same way, is waited for until the other has
  // travelled this far.
  LATE_START_PX: 56,
  // One far finger must travel this far to start the view, so a resting palm cannot.
  FAR_START_PX: 16,
  // The zoom follows the spread of far fingers only past this much change, so a pan cannot drift it.
  ZOOM_DEADBAND_PX: 12,
  WHEEL_STEP_PX: 50,
  // A scroll keeps to one axis when that axis moved at least this many times more than the other.
  SCROLL_AXIS_RATIO: 2,
  MOVE_GAIN_AT_FIT: 1.5,
  MOVE_GAIN_ZOOMED: 1,
  ZOOMED_RATIO: 2,
  // While zoomed, a fast swipe moves the pointer up to this many times further than a slow one.
  MOVE_ACCEL_MAX: 3,
  MOVE_ACCEL_SLOW_PX_MS: 0.25,
  MOVE_ACCEL_FAST_PX_MS: 1,
  MOVE_SPEED_SMOOTHING: 0.5,
  MOVE_SPEED_MIN_SAMPLE_MS: 8,
});

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function midpoint(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function hasTouch(touches, { id }) {
  return touches.some((touch) => touch.id === id);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function uniqueTouches(touches) {
  return touches.filter((touch, index) => touches.findIndex(({ id }) => id === touch.id) === index);
}

/** Slow fingers keep the base gain, so 1 px stays precise. Only a zoomed view accelerates. */
function moveGain(zoomRatio, speed) {
  const zoomed = clamp((zoomRatio - 1) / (GESTURE.ZOOMED_RATIO - 1), 0, 1);
  const base =
    GESTURE.MOVE_GAIN_AT_FIT + (GESTURE.MOVE_GAIN_ZOOMED - GESTURE.MOVE_GAIN_AT_FIT) * zoomed;
  const fast = clamp(
    (speed - GESTURE.MOVE_ACCEL_SLOW_PX_MS) /
      (GESTURE.MOVE_ACCEL_FAST_PX_MS - GESTURE.MOVE_ACCEL_SLOW_PX_MS),
    0,
    1,
  );
  return base * (1 + (GESTURE.MOVE_ACCEL_MAX - 1) * zoomed * fast);
}

/** Adding 0 turns the -0 that truncating a small negative gives into a plain 0. */
function wholeSteps(px) {
  return Math.trunc(px / GESTURE.WHEEL_STEP_PX) + 0;
}

function centroid(points) {
  const sum = points.reduce((total, { x, y }) => ({ x: total.x + x, y: total.y + y }), {
    x: 0,
    y: 0,
  });
  return { x: sum.x / points.length, y: sum.y / points.length };
}

/** Whether one finger moving from `fromA` to `a` and another from `fromB` to `b` go the same way. */
function sameWay(fromA, a, fromB, b) {
  const movedA = distance(a, fromA);
  const movedB = distance(b, fromB);
  if (movedA === 0 || movedB === 0) return false;
  const dot = (a.x - fromA.x) * (b.x - fromB.x) + (a.y - fromA.y) * (b.y - fromB.y);
  return dot / (movedA * movedB) >= GESTURE.SAME_DIRECTION;
}

const DEFAULT_SETTINGS = Object.freeze({
  mode: "gap",
  gapPx: GESTURE.TWO_FINGER_GAP_PX,
  closePinch: true,
});

// Fingers that land and lift without moving: two right-click and three middle-click, as on a
// laptop's trackpad. Keyed by how many landed.
const TAP_BUTTON = Object.freeze({ 2: 2, 3: 1 });

export function createGestureRecognizer({ zoomRatio, emit, settings = () => DEFAULT_SETTINGS }) {
  let state = "idle";
  let timer = null;
  // One finger: where it landed, where it last was, and whether its long press already fired.
  let origin = null;
  let last = null;
  let longPressed = false;
  let movedAt = 0;
  let speed = 0;
  // When a tap last lifted, to tell a bouncing touch from a real second tap.
  let tapLiftedAt = Number.NEGATIVE_INFINITY;
  // A finger that landed beyond the gap during a move, ignored until it clearly moves too or a
  // third finger lands.
  let resting = null;
  // Two fingers, or three with `c`: their last positions, the mode landing chose if any, and
  // unsent scroll distance. Until a mode is chosen the positions stay where the fingers landed,
  // and `seen` holds the first two fingers as the last move left them.
  let pair = null;
  // Fingers held through a cancel must not start a new gesture, so they are ignored until lifted.
  let fingersDown = false;
  let ignoreUntilLift = false;

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function startTimer(ms, callback) {
    timer = setTimeout(() => {
      timer = null;
      callback();
    }, ms);
  }

  function trackSpeed(travelled) {
    const now = Date.now();
    const elapsed = now - movedAt;
    movedAt = now;
    if (elapsed <= 0) return;
    const sample = travelled / Math.max(elapsed, GESTURE.MOVE_SPEED_MIN_SAMPLE_MS);
    speed += (sample - speed) * GESTURE.MOVE_SPEED_SMOOTHING;
  }

  function sendMove(dx, dy, travelled = Math.hypot(dx, dy)) {
    trackSpeed(travelled);
    const gain = moveGain(zoomRatio(), speed);
    emit({ type: "move", dx: dx * gain, dy: dy * gain });
  }

  function press(touch, nextState) {
    state = nextState;
    origin = touch;
    last = touch;
    movedAt = Date.now();
    speed = 0;
  }

  function pressForTap(touch) {
    press(touch, "pressed");
    longPressed = false;
    startTimer(GESTURE.LONG_PRESS_MS, () => {
      longPressed = true;
      emit({ type: "click", button: 2, count: 1 });
    });
  }

  /** Read at each landing, so a changed setting applies from the next gesture. */
  function scrollGapPx() {
    const { mode, gapPx } = settings();
    // With three-finger scrolling, two fingers never scroll, however close they land.
    return mode === "three" ? 0 : gapPx;
  }

  function pairFingers() {
    return pair.c ? [pair.a, pair.b, pair.c] : [pair.a, pair.b];
  }

  /**
   * Three fingers always scroll. Two that landed beyond the gap move the view whichever way they
   * go. Closer ones return null and wait for their motion to choose scroll or zoom, unless pinching
   * them is turned off, and then they scroll however they move.
   */
  function modeFromLanding([a, b, c]) {
    if (c) return "scroll";
    if (distance(a, b) >= scrollGapPx()) return "view";
    return settings().closePinch === false ? "scroll" : null;
  }

  function landPair(touches, mode = modeFromLanding(touches)) {
    // Only fingers that have not moved or already acted can still become a tap.
    const still =
      touches.length <= 3 &&
      (state === "idle" ||
        state === "tapWait" ||
        state === "secondPress" ||
        (state === "pressed" && !longPressed));
    const wasDragging = state === "dragging";
    clearTimer();
    const [a, b, c = null] = touches;
    pair = {
      a,
      b,
      c,
      still,
      tapFingers: c ? 3 : 2,
      mode,
      seen: [a, b],
      split: false,
      scrolled: false,
      axis: null,
      wheelX: 0,
      wheelY: 0,
      zoomSpread: distance(a, b),
    };
    state = c ? "threeFingerPending" : "twoFingerPending";
    // Fingers rested this long are not tapping.
    if (still) {
      startTimer(GESTURE.LONG_PRESS_MS, () => {
        if (pair) pair.still = false;
      });
    }
    if (wasDragging) emit({ type: "dragEnd" });
  }

  function sendView(a, b) {
    const before = midpoint(pair.a, pair.b);
    const after = midpoint(a, b);
    // The zoom trails the fingers' spread by the deadband, so wobble in a pan cancels out and a
    // real pinch starts smoothly.
    const spread = distance(a, b);
    const zoomSpread = clamp(
      pair.zoomSpread,
      spread - GESTURE.ZOOM_DEADBAND_PX,
      spread + GESTURE.ZOOM_DEADBAND_PX,
    );
    const factor = Math.max(zoomSpread, 1) / Math.max(pair.zoomSpread, 1);
    pair.zoomSpread = zoomSpread;
    emit({
      type: "view",
      factor,
      focusX: before.x,
      focusY: before.y,
      dx: after.x - before.x,
      dy: after.y - before.y,
    });
  }

  /** Decided once, at the first full step, so natural drift never scrolls sideways. */
  function lockScrollAxis() {
    if (pair.axis) return;
    const x = Math.abs(pair.wheelX);
    const y = Math.abs(pair.wheelY);
    if (Math.max(x, y) < GESTURE.WHEEL_STEP_PX) return;
    if (x >= y * GESTURE.SCROLL_AXIS_RATIO) pair.axis = "x";
    else if (y >= x * GESTURE.SCROLL_AXIS_RATIO) pair.axis = "y";
    else pair.axis = "both";
  }

  function sendScroll(now) {
    const before = centroid(pairFingers());
    const after = centroid(now);
    // Content follows the fingers, so fingers moving up scroll down.
    pair.wheelX += before.x - after.x;
    pair.wheelY += before.y - after.y;
    lockScrollAxis();
    if (pair.axis === "y") pair.wheelX = 0;
    if (pair.axis === "x") pair.wheelY = 0;
    const stepsX = wholeSteps(pair.wheelX);
    const stepsY = wholeSteps(pair.wheelY);
    if (stepsX === 0 && stepsY === 0) return;
    pair.wheelX -= stepsX * GESTURE.WHEEL_STEP_PX;
    pair.wheelY -= stepsY * GESTURE.WHEEL_STEP_PX;
    pair.scrolled = true;
    emit({ type: "scroll", stepsX, stepsY });
  }

  /** A scroll cannot resume once any of its fingers has lifted, so that ends it. */
  function endScroll() {
    if (!pair?.scrolled) return;
    pair.scrolled = false;
    emit({ type: "scrollEnd" });
  }

  /** Whether the fingers kept their distance from `from` to `to`, as fingers moving together do. */
  function keptDistance([fromA, fromB], [a, b]) {
    const travelled = Math.max(distance(a, fromA), distance(b, fromB));
    const change = Math.abs(distance(a, b) - distance(fromA, fromB));
    return change < travelled * GESTURE.PINCH_SHARE;
  }

  /**
   * For fingers that landed inside the gap: moving together scrolls, changing distance zooms. One
   * finger usually starts a frame or two early, which changes the distance by its head start.
   * That stops growing once both move, so fingers going the same way scroll when either their
   * whole motion or their latest move kept the distance. A lone mover decides only once it is
   * clearly anchored, and not while the other has just started after it the same way.
   */
  function modeFromMotion(a, b) {
    const landed = [pair.a, pair.b];
    const movedA = distance(a, pair.a);
    const movedB = distance(b, pair.b);
    const travelled = Math.max(movedA, movedB);
    if (Math.min(movedA, movedB) >= GESTURE.TWO_FINGER_DECIDE_PX) {
      const together =
        sameWay(pair.a, a, pair.b, b) &&
        (keptDistance(landed, [a, b]) ||
          (sameWay(pair.seen[0], a, pair.seen[1], b) && keptDistance(pair.seen, [a, b])));
      return together ? "scroll" : "view";
    }
    if (travelled < GESTURE.ANCHORED_PINCH_PX) return null;
    const lateStart =
      movedA >= movedB ? sameWay(pair.seen[1], b, pair.a, a) : sameWay(pair.seen[0], a, pair.b, b);
    if (lateStart && travelled < GESTURE.LATE_START_PX) return null;
    return keptDistance(landed, [a, b]) ? "scroll" : "view";
  }

  /** Scrolling starts on any real move. The view needs more, so a resting palm does nothing. */
  function startsMoving(now, mode) {
    const held = pairFingers();
    const moved = now.map((touch, index) => distance(touch, held[index]));
    if (mode === "scroll") return moved.some((px) => px > GESTURE.DEAD_ZONE_PX);
    return (
      moved.every((px) => px > GESTURE.DEAD_ZONE_PX) || Math.max(...moved) > GESTURE.FAR_START_PX
    );
  }

  function moveFingers(touches) {
    const held = pairFingers();
    const now = held.map(({ id }) => touches.find((touch) => touch.id === id));
    const moved = now.some(
      (touch, index) => touch && distance(touch, held[index]) > GESTURE.DEAD_ZONE_PX,
    );
    // After one of them lifts, the rest only decide whether this was still a tap. Browsers reuse
    // touch ids, so a later finger with a lifted finger's id must not continue the gesture.
    if (pair.split) {
      if (moved) pair.still = false;
      return;
    }
    if (now.includes(undefined)) return;
    if (state === "twoFingerPending" || state === "threeFingerPending") {
      if (moved) pair.still = false;
      const mode = pair.mode ?? modeFromMotion(now[0], now[1]);
      pair.seen = [now[0], now[1]];
      if (!mode || !startsMoving(now, mode)) return;
      state = mode === "view" ? "viewing" : "scrolling";
    }
    if (state === "viewing") sendView(now[0], now[1]);
    else sendScroll(now);
    [pair.a, pair.b] = now;
    if (pair.c) pair.c = now[2];
  }

  /**
   * A third finger joining two that have not chosen yet makes a three-finger gesture. Once two
   * fingers scroll or move the view, more fingers change nothing until all lift.
   */
  function joinThirdFinger(touches) {
    if (state !== "twoFingerPending" || pair.split || touches.length !== 3) return false;
    const a = touches.find((touch) => touch.id === pair.a.id);
    const b = touches.find((touch) => touch.id === pair.b.id);
    const c = touches.find((touch) => touch !== a && touch !== b);
    if (!a || !b || !c) return false;
    // The two-finger tap's timer keeps running, so all three must lift within the same time.
    Object.assign(pair, { a, b, c, mode: "scroll", seen: [a, b], tapFingers: 3 });
    state = "threeFingerPending";
    return true;
  }

  /**
   * One of three fingers that have not moved yet lifted, as a thumb that only grazed the screen
   * does. The two that stay go on as two fingers would, and lifting them is still a tap of three.
   */
  function dropThirdFinger(touches) {
    if (state !== "threeFingerPending" || touches.length !== 2) return false;
    const stay = pairFingers().filter((held) => hasTouch(touches, held));
    if (stay.length !== 2) return false;
    const [a, b] = stay;
    const mode = modeFromLanding([a, b]);
    Object.assign(pair, { a, b, c: null, mode, seen: [a, b], zoomSpread: distance(a, b) });
    state = "twoFingerPending";
    return true;
  }

  function moveOneFinger(touch) {
    if (state === "moving" || state === "dragging") {
      const { x, y } = last;
      last = touch;
      sendMove(touch.x - x, touch.y - y);
      return;
    }
    if (state !== "pressed" && state !== "secondPress") return;
    const travelled = distance(touch, origin);
    if (travelled <= GESTURE.DEAD_ZONE_PX) return;
    clearTimer();
    const startsDrag = state === "secondPress";
    state = startsDrag ? "dragging" : "moving";
    last = touch;
    if (startsDrag) emit({ type: "dragStart" });
    // Only the distance past the dead zone counts, so the pointer never jumps when it starts.
    const inside = GESTURE.DEAD_ZONE_PX / travelled;
    const dx = touch.x - origin.x;
    const dy = touch.y - origin.y;
    sendMove(dx - dx * inside, dy - dy * inside, travelled);
  }

  /** True while one finger is driving a press, move or drag. */
  function holdsOneFinger() {
    return (
      state === "pressed" || state === "secondPress" || state === "moving" || state === "dragging"
    );
  }

  /**
   * A finger landing mid-move beyond the gap rests until it clearly moves, since it could only move
   * the view. Returns true if it is resting.
   */
  function restSecondFinger(touches) {
    if (state !== "moving" && state !== "dragging") return false;
    const moving = touches.find((touch) => touch.id === last.id);
    const other = touches.find((touch) => touch.id !== last.id);
    if (!moving || !other || distance(moving, other) < scrollGapPx()) return false;
    resting = other;
    return true;
  }

  /** A resting finger that travels is a real second finger. It landed beyond the gap. */
  function wakeRestingFinger(touches) {
    const moving = touches.find((touch) => touch.id === last.id);
    const other = touches.find((touch) => touch.id === resting.id);
    if (!moving || !other || distance(other, resting) <= GESTURE.FAR_START_PX) return false;
    resting = null;
    landPair([moving, other], "view");
    return true;
  }

  /** A third finger landing beside a resting one makes three fingers, which scroll. */
  function joinRestingFinger(touches) {
    const moving = touches.find((touch) => touch.id === last.id);
    const other = touches.find((touch) => touch.id === resting.id);
    const third = touches.find((touch) => touch !== moving && touch !== other);
    if (touches.length !== 3 || !moving || !other) return;
    resting = null;
    landPair([moving, other, third]);
  }

  /** The finger driving the gesture lifted and a resting one stayed, which must do nothing. */
  function leaveRestingFinger() {
    const wasDragging = state === "dragging";
    clearTimer();
    resting = null;
    state = "idle";
    ignoreUntilLift = true;
    if (wasDragging) emit({ type: "dragEnd" });
  }

  function abandonGesture() {
    const wasDragging = state === "dragging";
    endScroll();
    clearTimer();
    pair = null;
    resting = null;
    state = "idle";
    if (wasDragging) emit({ type: "dragEnd" });
  }

  return {
    touchStart(list) {
      const touches = uniqueTouches(list);
      fingersDown = true;
      // A lone touch can only be a new finger, so a cancel whose lift never came cannot block it.
      if (ignoreUntilLift && touches.length > 1) return;
      ignoreUntilLift = false;
      if (pair) {
        if (!joinThirdFinger(touches)) pair.still = false;
        return;
      }
      if (resting) {
        joinRestingFinger(touches);
        return;
      }
      // The finger being followed is gone without an end, so this is a new gesture.
      if (holdsOneFinger() && !hasTouch(touches, last)) abandonGesture();
      if (touches.length >= 2) {
        if (!restSecondFinger(touches)) landPair(touches);
        return;
      }
      const [touch] = touches;
      const bounced = Date.now() - tapLiftedAt < GESTURE.TAP_BOUNCE_MS;
      if (state === "tapWait") {
        clearTimer();
        // The same tap landing again, so the click it already owes still comes after its lift.
        if (bounced) pressForTap(touch);
        else press(touch, "secondPress");
      } else if (state === "idle") {
        if (bounced) ignoreUntilLift = true;
        else pressForTap(touch);
      }
    },

    touchMove(list) {
      if (ignoreUntilLift) return;
      const touches = uniqueTouches(list);
      if (resting && wakeRestingFinger(touches)) return;
      if (pair) {
        moveFingers(touches);
      } else if (last) {
        const touch = touches.find(({ id }) => id === last.id);
        if (touch) moveOneFinger(touch);
      }
    },

    touchEnd(list) {
      const touches = uniqueTouches(list);
      fingersDown = touches.length > 0;
      if (ignoreUntilLift) {
        ignoreUntilLift = fingersDown;
        return;
      }
      if (touches.length > 0) {
        if (pair && !pairFingers().every((held) => hasTouch(touches, held))) {
          if (dropThirdFinger(touches)) return;
          pair.split = true;
          endScroll();
        } else if (resting && !hasTouch(touches, last)) {
          leaveRestingFinger();
        } else if (resting && !hasTouch(touches, resting)) {
          resting = null;
        }
        return;
      }
      const ended = state;
      const tapButton = pair?.still ? TAP_BUTTON[pair.tapFingers] : undefined;
      if (ended === "tapWait") return;
      endScroll();
      clearTimer();
      pair = null;
      resting = null;
      state = "idle";
      if (ended === "pressed" && !longPressed) {
        tapLiftedAt = Date.now();
        state = "tapWait";
        startTimer(GESTURE.DOUBLE_TAP_MS, () => {
          state = "idle";
          emit({ type: "click", button: 0, count: 1 });
        });
      } else if (ended === "secondPress") {
        tapLiftedAt = Date.now();
        emit({ type: "click", button: 0, count: 2 });
      } else if (ended === "dragging") {
        emit({ type: "dragEnd" });
      } else if (tapButton) {
        emit({ type: "click", button: tapButton, count: 1 });
      }
    },

    cancel() {
      ignoreUntilLift = fingersDown;
      abandonGesture();
    },
  };
}
