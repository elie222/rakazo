// The touch trackpad. Fingers on the stage move a local pointer that lives in desktop coordinates,
// so it stays on the same desktop point through zoom, pan and resize. Input reaches noVNC as
// ordinary mouse and wheel events on its canvas.

import { createGestureRecognizer, GESTURE } from "./remote-gestures.js";
import { heldOnCanvas } from "./remote-keys.js";

const SHIFT_KEYSYM = 0xffe1;
const SHIFT_CODE = "ShiftLeft";
const CAPTURE_OVERLAY_ID = "noVNC_mouse_capture_elem";
const MOUSE_EDGE_PX = 24;
// How far inside the stage a view gesture leaves a pointer it would otherwise carry away.
const POINTER_INSET_PX = 8;
// How long the stage ignores new touches after a dock control moved. The second tap of a double
// tap on that control would otherwise land on the desktop where the control used to be.
const DOCK_TAP_GUARD_MS = 350;
const PREVIEW_DOUBLE_TAP_MS = 300;
const TRACKPAD_ROOT_CLASS = "remote-trackpad-on";
const LOCKED_EVENTS = ["touchmove", "gesturestart", "gesturechange", "wheel"];
// A floating panel marked with this attribute scrolls itself while the page stays locked.
const SCROLLS_ITSELF = "[data-scrolls-itself]";
const SLIDER = 'input[type="range"]';
// A mouse event's `buttons` mask for each `button`: left, middle, right.
const BUTTONS_MASK = [1, 4, 2];
// Two fingers may pinch the desktop below fit. Stopped at fit, it left the fingers' grip and
// jumped to the middle, so pinching back out started from somewhere else.
const PINCH = Object.freeze({ belowFit: true });

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function cancel(event) {
  if (event.cancelable !== false) event.preventDefault();
}

/** One finger or a wheel over a panel that has more to show. A pinch never counts. */
function scrollsOwnPanel(event) {
  if (event.type !== "touchmove" && event.type !== "wheel") return false;
  if (event.touches?.length > 1) return false;
  const panel = event.target?.closest?.(SCROLLS_ITSELF);
  return Boolean(panel) && panel.scrollHeight > panel.clientHeight;
}

/** A slider follows the finger itself, which a cancelled move would stop. */
function dragsSlider(event) {
  return event.type === "touchmove" && Boolean(event.target?.closest?.(SLIDER));
}

function lockPage(event) {
  if (!scrollsOwnPanel(event) && !dragsSlider(event)) cancel(event);
}

/**
 * Keeps the embed page from scrolling, bouncing or zooming. Cancelling a default does not stop
 * noVNC from handling the same event. Returns the function that releases the lock.
 */
export function attachPageLock(
  documentTarget = globalThis.document,
  windowTarget = documentTarget?.defaultView ?? globalThis,
) {
  const listen = { capture: true, passive: false };
  const visualViewport = windowTarget?.visualViewport;
  // iOS can move the layout viewport to reveal a focused field, whatever the page's CSS says.
  const returnToOrigin = () => {
    if (windowTarget.scrollX || windowTarget.scrollY) windowTarget.scrollTo(0, 0);
    const body = documentTarget.body;
    if (body?.scrollTop) body.scrollTop = 0;
    if (body?.scrollLeft) body.scrollLeft = 0;
  };
  for (const type of LOCKED_EVENTS) documentTarget.addEventListener(type, lockPage, listen);
  windowTarget?.addEventListener?.("scroll", returnToOrigin);
  visualViewport?.addEventListener("scroll", returnToOrigin);
  visualViewport?.addEventListener("resize", returnToOrigin);
  return () => {
    for (const type of LOCKED_EVENTS) documentTarget.removeEventListener(type, lockPage, listen);
    windowTarget?.removeEventListener?.("scroll", returnToOrigin);
    visualViewport?.removeEventListener("scroll", returnToOrigin);
    visualViewport?.removeEventListener("resize", returnToOrigin);
  };
}

/**
 * Pans a zoomed view when a real mouse nears a stage edge. It listens on the document because
 * noVNC's capture overlay covers the stage while a button is held.
 */
export function attachMouseEdgePan({ view, stage, documentTarget = globalThis.document }) {
  const onMouseMove = (event) => {
    if (!event.isTrusted || !(view.isZoomed() || view.isMoved())) return;
    if (!stage.contains(event.target) && event.target?.id !== CAPTURE_OVERLAY_ID) return;
    view.keepVisible(event.clientX, event.clientY, MOUSE_EDGE_PX);
  };
  documentTarget.addEventListener("mousemove", onMouseMove, true);
  return () => documentTarget.removeEventListener("mousemove", onMouseMove, true);
}

/**
 * Watching without control. No input reaches the computer here, so one finger is free to pan, two
 * fingers zoom and pan, and a double tap returns to fit.
 */
export function attachPreviewGestures({ stage, view }) {
  let fingers = [];
  let travelled = 0;
  let usedTwo = false;
  let lastTapAt = Number.NEGATIVE_INFINITY;
  const listen = { capture: true, passive: false };

  const read = (event) =>
    Array.from(event.touches ?? [])
      .filter((touch) => stage.contains(touch.target))
      .slice(0, 2)
      .map((touch) => ({ id: touch.identifier, x: touch.clientX, y: touch.clientY }));
  const consume = (event) => {
    cancel(event);
    event.stopPropagation();
  };
  const sameFingers = (next) =>
    next.length === fingers.length && next.every(({ id }, index) => id === fingers[index].id);

  function moveTwo([a, b], [c, d]) {
    const before = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const spread = Math.hypot(a.x - b.x, a.y - b.y);
    if (spread > 0) {
      const factor = Math.hypot(c.x - d.x, c.y - d.y) / spread;
      if (factor !== 1) view.zoomAt(factor, before.x, before.y, PINCH);
    }
    view.panBy((c.x + d.x) / 2 - before.x, (c.y + d.y) / 2 - before.y);
  }

  function onStart(event) {
    consume(event);
    if (fingers.length === 0) {
      travelled = 0;
      usedTwo = false;
    }
    fingers = read(event);
    if (fingers.length > 1) usedTwo = true;
  }

  function onMove(event) {
    consume(event);
    const next = read(event);
    if (sameFingers(next) && next.length === 2) moveTwo(fingers, next);
    else if (sameFingers(next) && next.length === 1) {
      const dx = next[0].x - fingers[0].x;
      const dy = next[0].y - fingers[0].y;
      travelled += Math.hypot(dx, dy);
      if (travelled > GESTURE.DEAD_ZONE_PX) view.panBy(dx, dy);
    }
    fingers = next;
  }

  function onEnd(event, cancelled = false) {
    consume(event);
    fingers = read(event);
    if (fingers.length > 0) return;
    // A cancelled touch was taken by the browser or the system, so it is never a tap.
    if (cancelled || usedTwo || travelled > GESTURE.DEAD_ZONE_PX) {
      lastTapAt = Number.NEGATIVE_INFINITY;
      return;
    }
    const now = Date.now();
    if (now - lastTapAt < PREVIEW_DOUBLE_TAP_MS) {
      lastTapAt = Number.NEGATIVE_INFINITY;
      view.fit();
    } else {
      lastTapAt = now;
    }
  }

  const onCancel = (event) => onEnd(event, true);

  stage.addEventListener("touchstart", onStart, listen);
  stage.addEventListener("touchmove", onMove, listen);
  stage.addEventListener("touchend", onEnd, listen);
  stage.addEventListener("touchcancel", onCancel, listen);
  return () => {
    stage.removeEventListener("touchstart", onStart, listen);
    stage.removeEventListener("touchmove", onMove, listen);
    stage.removeEventListener("touchend", onEnd, listen);
    stage.removeEventListener("touchcancel", onCancel, listen);
  };
}

/**
 * Browsers round MouseEvent coordinates to whole CSS pixels, which is several desktop pixels at
 * fit on a phone. This keeps the exact point, including when noVNC's capture overlay clones the
 * event through its constructor.
 */
function exactPointEvent(Base) {
  return class extends Base {
    constructor(type, init) {
      super(type, init);
      Object.defineProperties(this, {
        clientX: { value: init.clientX },
        clientY: { value: init.clientY },
      });
    }
  };
}

const INERT_TRACKPAD = Object.freeze({
  setEnabled() {},
  isEnabled: () => false,
  isDirectTouch: () => true,
  pointerClient: () => null,
  subscribe: () => () => {},
  viewChanged() {},
  suppressTaps() {},
  detach() {},
});

export function attachRemoteTrackpad(
  rfb,
  {
    toggle,
    stage,
    surface,
    pointer,
    view,
    modifiers,
    holdModifiers,
    scrollModifiers,
    gestureSettings,
    documentTarget = globalThis.document,
  },
) {
  if (!toggle || !stage || !surface || !view || !documentTarget || rfb.viewOnly) {
    return INERT_TRACKPAD;
  }

  const windowTarget = documentTarget.defaultView ?? globalThis;
  const root = documentTarget.documentElement;
  const releasePage = attachPageLock(documentTarget, windowTarget);
  const ExactMouseEvent = exactPointEvent(MouseEvent);
  const ExactWheelEvent = exactPointEvent(WheelEvent);
  // The hook owns Shift so that it can keep one the person holds. Without it, a Shift held on the
  // hardware keyboard is already down and stays theirs.
  const withModifiers =
    modifiers ??
    ((fn, { shift = false } = {}) => {
      const press = shift && !heldOnCanvas(rfb, SHIFT_KEYSYM);
      if (press) rfb.sendKey(SHIFT_KEYSYM, SHIFT_CODE, true);
      fn();
      if (press && !heldOnCanvas(rfb, SHIFT_KEYSYM)) rfb.sendKey(SHIFT_KEYSYM, SHIFT_CODE, false);
    });
  const holdForDrag = holdModifiers ?? (() => () => {});
  const startScrollModifiers = scrollModifiers ?? (() => ({ run: withModifiers, end() {} }));

  let enabled = false;
  // Off because a real mouse arrived, rather than because the person chose direct touch.
  let mouseTookOver = false;
  let detached = false;
  let buttonHeld = false;
  let releaseDragModifiers = null;
  let scrollGesture = null;
  // The pointer, and the point noVNC last received, in desktop pixels.
  let at = null;
  let sentAt = null;
  // The client point of the last mouse event, for a release after the canvas is gone.
  let deliveredAt = { clientX: 0, clientY: 0 };
  let liveTouches = [];
  let ignoreTouchesUntil = 0;
  const listeners = new Set();

  const canvas = () => surface.querySelector("canvas");

  function desktopSize() {
    const found = canvas();
    return found?.width > 0 && found.height > 0 ? found : null;
  }

  /** Places the pointer once the desktop has a size. False until then. */
  function ensurePointer() {
    const size = desktopSize();
    if (!size) return false;
    at ??= { x: size.width / 2, y: size.height / 2 };
    at.x = clamp(at.x, 0, size.width - 1);
    at.y = clamp(at.y, 0, size.height - 1);
    return true;
  }

  function drawPointer() {
    if (!pointer) return;
    const hidden = !enabled || !ensurePointer();
    pointer.toggleAttribute("hidden", hidden);
    if (hidden) return;
    const client = view.toClient(at.x, at.y);
    pointer.style.transform = `translate(${client.x}px, ${client.y}px)`;
  }

  /** Measured from the canvas's real box, because that is what noVNC measures from. */
  function deliveryPoint() {
    const box = canvas().getBoundingClientRect();
    const { scale } = view.placement();
    return { clientX: box.left + at.x * scale, clientY: box.top + at.y * scale };
  }

  // While a button is down, noVNC only releases its capture when a mouseup reaches this overlay.
  function captureOverlay() {
    const overlay = documentTarget.getElementById?.(CAPTURE_OVERLAY_ID);
    return overlay && overlay.style?.display !== "none" ? overlay : null;
  }

  function sendMouse(type, button = 0) {
    const overlay = type === "mouseup" ? captureOverlay() : null;
    const placed = ensurePointer();
    // noVNC removes its canvas before it reports a disconnect. The overlay still needs this
    // mouseup, or it stays over the whole page and blocks every control.
    if (!placed && !overlay) return;
    if (placed) deliveredAt = deliveryPoint();
    (overlay ?? canvas()).dispatchEvent(
      new ExactMouseEvent(type, {
        bubbles: true,
        cancelable: true,
        ...deliveredAt,
        button,
        buttons: type === "mousedown" ? BUTTONS_MASK[button] : 0,
      }),
    );
  }

  function syncPointer() {
    if (sentAt && sentAt.x === at.x && sentAt.y === at.y) return;
    sendMouse("mousemove");
    sentAt = { ...at };
  }

  function moveBy(dx, dy) {
    if (!ensurePointer()) return;
    const size = desktopSize();
    const { scale } = view.placement();
    const wantedX = at.x + dx / scale;
    const wantedY = at.y + dy / scale;
    at.x = clamp(wantedX, 0, size.width - 1);
    at.y = clamp(wantedY, 0, size.height - 1);
    const client = view.toClient(at.x, at.y);
    view.keepVisible(client.x, client.y);
    // A finger that goes on past the desktop's edge slides the view the other way, a little, so
    // the edge row comes away from the phone's edge without switching to two fingers.
    view.pushPastEdge((at.x - wantedX) * scale, (at.y - wantedY) * scale);
    drawPointer();
    syncPointer();
  }

  function clickAt(button, count) {
    if (!ensurePointer()) return;
    syncPointer();
    withModifiers(() => {
      for (let index = 0; index < count; index += 1) {
        sendMouse("mousedown", button);
        sendMouse("mouseup", button);
      }
    });
  }

  function pressForDrag() {
    if (!ensurePointer()) return;
    syncPointer();
    buttonHeld = true;
    // If the keys are released first, as on blur, the drag still drops with its modifiers down.
    releaseDragModifiers = holdForDrag(interrupt);
    sendMouse("mousedown", 0);
  }

  /** Every way a drag ends comes through here, and the modifiers must outlast the drop. */
  function releaseDrag() {
    if (!buttonHeld) return;
    buttonHeld = false;
    try {
      sendMouse("mouseup", 0);
    } finally {
      releaseDragModifiers?.();
      releaseDragModifiers = null;
    }
  }

  function sendWheelSteps(steps) {
    const target = canvas();
    const deltaY = Math.sign(steps) * GESTURE.WHEEL_STEP_PX;
    for (let index = 0; index < Math.abs(steps); index += 1) {
      target.dispatchEvent(
        new ExactWheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          ...deliveryPoint(),
          deltaY,
          deltaMode: 0,
        }),
      );
    }
  }

  // X never receives horizontal wheel buttons from noVNC, so sideways scroll is Shift+wheel.
  function scrollBy(stepsX, stepsY, wrap) {
    if (!canvas() || !ensurePointer()) return;
    syncPointer();
    if (stepsY !== 0) wrap(() => sendWheelSteps(stepsY));
    if (stepsX !== 0) wrap(() => sendWheelSteps(stepsX), { shift: true });
  }

  /** One scroll gesture keeps the modifiers it started with, however many steps it sends. */
  function scrollInGesture(stepsX, stepsY) {
    if (!canvas() || !ensurePointer()) return;
    scrollGesture ??= startScrollModifiers();
    scrollBy(stepsX, stepsY, scrollGesture.run);
  }

  function endScrollGesture() {
    scrollGesture?.end();
    scrollGesture = null;
  }

  function keepPointerOnStage() {
    if (!ensurePointer()) return;
    const box = view.visibleBox();
    const client = view.toClient(at.x, at.y);
    const x = clamp(client.x, box.left + POINTER_INSET_PX, box.left + box.width - POINTER_INSET_PX);
    const y = clamp(client.y, box.top + POINTER_INSET_PX, box.top + box.height - POINTER_INSET_PX);
    if (x !== client.x || y !== client.y) at = view.toDesktop(x, y);
    drawPointer();
  }

  /**
   * A view change must not leave the next tap aimed at a point the person cannot see. This brings
   * back only a pointer that is off stage. One still on stage stays exactly put.
   */
  function rescuePointer() {
    if (!ensurePointer()) return;
    const box = view.visibleBox();
    const { x, y } = view.toClient(at.x, at.y);
    const onStage =
      x >= box.left && x <= box.left + box.width && y >= box.top && y <= box.top + box.height;
    if (!onStage) keepPointerOnStage();
  }

  /** Keeps the pointer on the same part of the screen when the remote resolution changes. */
  function remapPointer({ from, to }) {
    if (at) at = { x: (at.x * to.width) / from.width, y: (at.y * to.height) / from.height };
    // Whatever noVNC last received was in the old resolution.
    sentAt = null;
  }

  function changeView({ factor, focusX, focusY, dx, dy }) {
    if (factor !== 1) view.zoomAt(factor, focusX, focusY, PINCH);
    if (dx !== 0 || dy !== 0) view.panBy(dx, dy);
    rescuePointer();
    drawPointer();
  }

  const recognizer = createGestureRecognizer({
    zoomRatio: () => {
      const { scale, fit } = view.placement();
      return scale / fit;
    },
    settings: gestureSettings,
    emit: (event) => {
      if (event.type === "move") moveBy(event.dx, event.dy);
      else if (event.type === "click") clickAt(event.button, event.count);
      else if (event.type === "dragStart") pressForDrag();
      else if (event.type === "dragEnd") releaseDrag();
      else if (event.type === "view") changeView(event);
      else if (event.type === "scroll") scrollInGesture(event.stepsX, event.stepsY);
      else if (event.type === "scrollEnd") endScrollGesture();
    },
  });

  /** Ends any gesture. With no finger known to be down, nothing is left waiting for a lift. */
  function interrupt() {
    recognizer.cancel();
    if (liveTouches.length === 0) recognizer.touchEnd([]);
  }

  const stageTouches = (event) =>
    Array.from(event.touches ?? [])
      .filter((touch) => stage.contains(touch.target))
      .map((touch) => ({ id: touch.identifier, x: touch.clientX, y: touch.clientY }));

  function consume(event) {
    cancel(event);
    event.stopPropagation();
  }

  function onTouchStart(event) {
    if (!enabled) return;
    consume(event);
    const touches = stageTouches(event);
    if (Date.now() < ignoreTouchesUntil) {
      liveTouches = touches;
      recognizer.touchStart(touches);
      recognizer.cancel();
      return;
    }
    const landed = Array.from(event.changedTouches ?? [], (touch) => touch.identifier);
    // A finger the browser no longer lists lifted without telling us. So did one whose id just
    // landed again, because browsers reuse ids.
    const kept = liveTouches.filter(
      ({ id }) => !landed.includes(id) && touches.some((touch) => touch.id === id),
    );
    if (kept.length < liveTouches.length) {
      recognizer.cancel();
      recognizer.touchEnd(kept);
    }
    liveTouches = touches;
    recognizer.touchStart(touches);
  }

  function onTouchMove(event) {
    if (!enabled) return;
    consume(event);
    liveTouches = stageTouches(event);
    recognizer.touchMove(liveTouches);
  }

  function onTouchEnd(event) {
    if (!enabled) return;
    consume(event);
    liveTouches = stageTouches(event);
    recognizer.touchEnd(liveTouches);
  }

  function onTouchCancel(event) {
    if (!enabled) return;
    consume(event);
    // A stray cancel for a touch that already ended must not cost a click still on its way.
    const known = Array.from(event.changedTouches ?? []).some((touch) =>
      liveTouches.some(({ id }) => id === touch.identifier),
    );
    if (!known) return;
    liveTouches = stageTouches(event);
    recognizer.cancel();
    recognizer.touchEnd(liveTouches);
  }

  function applyMode(next, byMouse) {
    if (detached || (next === enabled && byMouse === mouseTookOver)) return;
    // Fingers are no longer tracked once off, so none may be left waiting for a lift.
    if (!next) {
      recognizer.cancel();
      recognizer.touchEnd([]);
    }
    enabled = next;
    mouseTookOver = byMouse;
    liveTouches = [];
    const label = enabled ? "Use direct touch" : "Use trackpad";
    toggle.setAttribute("aria-pressed", String(enabled));
    toggle.setAttribute("aria-label", label);
    toggle.setAttribute("title", label);
    toggle.classList.toggle("active", enabled);
    root?.classList?.toggle(TRACKPAD_ROOT_CLASS, enabled);
    // noVNC's own touch gestures send remote input and cannot pan the local view. A mouse can
    // edge-pan, so it keeps the view it found.
    if (!enabled && !byMouse) view.fit();
    // The mouse may have zoomed or panned away from the pointer.
    if (enabled) rescuePointer();
    drawPointer();
    for (const listener of listeners) listener();
  }

  const setEnabled = (next) => applyMode(next, false);
  const onToggleClick = () => setEnabled(!enabled);

  // A real mouse moving means the person has one, so hand them direct control. Browsers also send
  // still moves of their own (Chromium does after a page lays out), which mean nothing.
  function onMouseMove(event) {
    if (event.isTrusted && enabled && (event.movementX || event.movementY)) applyMode(false, true);
  }

  const onConnect = () => drawPointer();
  // The stage follows the visual viewport, and a move alone fires no ResizeObserver. The host
  // attaches the keyboard bridge first, so its listener has already updated the stage's position.
  const onViewportChange = () => drawPointer();
  const visualViewport = windowTarget.visualViewport;
  const touchOptions = { capture: true, passive: false };

  function detach() {
    if (detached) return;
    interrupt();
    detached = true;
    enabled = false;
    stage.removeEventListener("touchstart", onTouchStart, touchOptions);
    stage.removeEventListener("touchmove", onTouchMove, touchOptions);
    stage.removeEventListener("touchend", onTouchEnd, touchOptions);
    stage.removeEventListener("touchcancel", onTouchCancel, touchOptions);
    stage.removeEventListener("mousemove", onMouseMove, true);
    toggle.removeEventListener("click", onToggleClick);
    windowTarget.removeEventListener?.("blur", interrupt);
    rfb.removeEventListener?.("connect", onConnect);
    rfb.removeEventListener?.("disconnect", interrupt);
    visualViewport?.removeEventListener("scroll", onViewportChange);
    visualViewport?.removeEventListener("resize", onViewportChange);
    releasePage();
    root?.classList?.remove(TRACKPAD_ROOT_CLASS);
    pointer?.toggleAttribute("hidden", true);
  }

  stage.addEventListener("touchstart", onTouchStart, touchOptions);
  stage.addEventListener("touchmove", onTouchMove, touchOptions);
  stage.addEventListener("touchend", onTouchEnd, touchOptions);
  stage.addEventListener("touchcancel", onTouchCancel, touchOptions);
  stage.addEventListener("mousemove", onMouseMove, true);
  toggle.addEventListener("click", onToggleClick);
  windowTarget.addEventListener?.("blur", interrupt);
  rfb.addEventListener?.("connect", onConnect);
  rfb.addEventListener?.("disconnect", interrupt);
  visualViewport?.addEventListener("scroll", onViewportChange);
  visualViewport?.addEventListener("resize", onViewportChange);
  toggle.hidden = false;
  setEnabled(true);

  return {
    setEnabled,
    isEnabled: () => enabled,
    /** True only when the person chose direct touch, not when a mouse took over. */
    isDirectTouch: () => !enabled && !mouseTookOver,
    /** Where the pointer is on screen, or null until the desktop has a size. */
    pointerClient: () => (ensurePointer() ? view.toClient(at.x, at.y) : null),
    /** Calls `listener` when the trackpad turns on or off. Returns the function that stops it. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** The host calls this from the view's onChange, so the pointer follows every change. */
    viewChanged({
      keyboardOpened = false,
      restored = false,
      covered = false,
      desktopChange = null,
      resized = false,
    } = {}) {
      if (detached) return;
      if (desktopChange) remapPointer(desktopChange);
      if ((keyboardOpened || covered) && enabled && ensurePointer()) {
        const client = view.toClient(at.x, at.y);
        view.keepVisible(client.x, client.y);
      }
      if ((restored || resized) && enabled) rescuePointer();
      drawPointer();
    },
    /** A dock control just moved, so the next touch may be the rest of a tap on it. */
    suppressTaps() {
      ignoreTouchesUntil = Date.now() + DOCK_TAP_GUARD_MS;
    },
    detach,
  };
}
