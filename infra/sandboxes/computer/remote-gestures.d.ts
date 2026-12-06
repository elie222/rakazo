export const GESTURE: Readonly<{
  DEAD_ZONE_PX: 6;
  DOUBLE_TAP_MS: 200;
  TAP_BOUNCE_MS: 40;
  LONG_PRESS_MS: 500;
  TWO_FINGER_GAP_PX: 120;
  TWO_FINGER_DECIDE_PX: 8;
  SAME_DIRECTION: 0.5;
  ANCHORED_PINCH_PX: 28;
  PINCH_SHARE: 0.5;
  FAR_START_PX: 16;
  ZOOM_DEADBAND_PX: 12;
  WHEEL_STEP_PX: 50;
  SCROLL_AXIS_RATIO: 2;
  MOVE_GAIN_AT_FIT: 1.5;
  MOVE_GAIN_ZOOMED: 1;
  ZOOMED_RATIO: 2;
  MOVE_ACCEL_MAX: 3;
  MOVE_ACCEL_SLOW_PX_MS: 0.25;
  MOVE_ACCEL_FAST_PX_MS: 1;
  MOVE_SPEED_SMOOTHING: 0.5;
  MOVE_SPEED_MIN_SAMPLE_MS: 8;
}>;

/**
 * How two fingers scroll. With "gap", fingers that land closer than `gapPx` and move together
 * scroll, and with `closePinch` off they scroll however they move, so only fingers further apart
 * zoom. With "three", two fingers never scroll and three do. A missing `closePinch` counts as on.
 */
export type GestureSettings = { mode: "gap" | "three"; gapPx: number; closePinch?: boolean };

export type GestureTouch = { id: number; x: number; y: number };

export type GestureEvent =
  | { type: "move"; dx: number; dy: number }
  /** 0 is the left button, 1 the middle and 2 the right. */
  | { type: "click"; button: 0 | 1 | 2; count: 1 | 2 }
  | { type: "dragStart" }
  | { type: "dragEnd" }
  /** Zoom around the focus first, then pan, so the content stays under the fingers. */
  | { type: "view"; factor: number; focusX: number; focusY: number; dx: number; dy: number }
  /** Whole wheel steps. Positive scrolls right and down. */
  | { type: "scroll"; stepsX: number; stepsY: number }
  /** Follows the last `scroll` of a gesture, when a finger lifts or the touch is cancelled. */
  | { type: "scrollEnd" };

/** Each call takes every touch still active after the change, so the last lift passes `[]`. */
export type GestureRecognizer = {
  touchStart(touches: GestureTouch[]): void;
  touchMove(touches: GestureTouch[]): void;
  touchEnd(touches: GestureTouch[]): void;
  /**
   * Drops any pending click, releases a held drag, and ignores fingers still down until they lift.
   * On touchcancel, follow it with `touchEnd(remainingTouches)`, because no lift event will come
   * for the cancelled touches.
   */
  cancel(): void;
};

export function createGestureRecognizer(options: {
  /** The current scale divided by the fit scale, so 1 at fit. */
  zoomRatio: () => number;
  emit: (event: GestureEvent) => void;
  /** Read at each landing. Defaults to "gap" with `TWO_FINGER_GAP_PX`. */
  settings?: () => GestureSettings;
}): GestureRecognizer;
