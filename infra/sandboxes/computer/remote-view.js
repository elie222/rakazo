// The zoomable view of the remote desktop. noVNC scales its canvas to fit the box it measures, so
// the view really resizes that box and moves it with translate(). Every input path then maps to
// the right desktop pixel at any zoom, with no coordinate rewriting.

const MAX_SCALE = 2;
// A pinch may shrink the desktop below fit, down to this share of fit. Stopping a pinch dead at fit
// lost the fingers' grip, so the desktop can go a little smaller and come back under them.
export const MIN_FIT_SHARE = 0.5;
// A stage this much shorter than its full height, at the same width, has a keyboard over it.
const KEYBOARD_SHRINK_PX = 120;
// A keyboard has closed only once the stage is back within this of its full height, so switching
// to a shorter layout (language, emoji, voice) is not a close.
const KEYBOARD_CLOSED_PX = 60;
// A rotation can arrive as a width change and then a height change. Heights this soon after a
// width change are still the rotation, not a keyboard.
const ROTATION_SETTLE_MS = 400;
const FIT_TOLERANCE = 1.0001;
const DEFAULT_VISIBLE_MARGIN_PX = 32;
// A view the person moved can leave the stage, but this much of the desktop always stays on it.
const KEEP_ON_STAGE_PX = 64;
// The most of the stage the Keys panel may cover, so a desktop row can always be brought into view
// above it. embed.html holds the panel to the same limit.
export const MAX_COVERED_SHARE = 0.6;
// One row of keys with its padding, which even a very short stage keeps.
const MIN_COVERED_PX = 56;
const TARGET_STYLES = ["position", "left", "top", "width", "height", "transform"];
const NO_KEYBOARD_CHANGE = Object.freeze({ keyboardOpened: false, restored: false, closed: false });

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** The positions that show the most desktop: one when it fits, otherwise edge to edge. */
function restingRange(stageSize, contentSize, covered) {
  const visible = stageSize - covered;
  if (contentSize <= visible) {
    const centered = Math.min((stageSize - contentSize) / 2, visible - contentSize);
    return { low: centered, high: centered };
  }
  return { low: visible - contentSize, high: 0 };
}

/** `covered` is how much of the stage's far edge is hidden by floating controls. */
function placeAxis(stageSize, contentSize, center, scale, covered, free) {
  const wanted = stageSize / 2 - center * scale;
  if (free) {
    const visible = stageSize - covered;
    const keep = Math.min(KEEP_ON_STAGE_PX, contentSize, visible);
    return clamp(wanted, keep - contentSize, visible - keep);
  }
  const { low, high } = restingRange(stageSize, contentSize, covered);
  return clamp(wanted, low, high);
}

/** The scale at which the whole desktop just fits the stage. */
function fitScale(stage, desktop) {
  return Math.min(stage.width / desktop.width, stage.height / desktop.height);
}

/**
 * Where the desktop sits in the stage. `center*` are desktop coordinates at the stage center.
 * `free` is a view the person moved, which may pass the stage edges. A `fitShare` under 1 is a
 * view pinched below fit, kept as a share of fit so it follows the stage as fit changes.
 */
export function computeView({
  stage,
  desktop,
  scale,
  centerX,
  centerY,
  coveredBottom = 0,
  free = false,
  fitShare = 1,
}) {
  const fit = fitScale(stage, desktop);
  const applied =
    fitShare < 1
      ? fit * Math.max(MIN_FIT_SHARE, fitShare)
      : Math.min(Math.max(fit, MAX_SCALE), Math.max(fit, scale));
  const width = desktop.width * applied;
  const height = desktop.height * applied;
  return {
    fit,
    scale: applied,
    width,
    height,
    x: placeAxis(stage.width, width, centerX, applied, 0, free),
    y: placeAxis(stage.height, height, centerY, applied, coveredBottom, free),
  };
}

/** Limits a pointer-following move so it never pushes the desktop further past the stage edge. */
function followAxis(delta, position, stageSize, contentSize, covered) {
  const { low, high } = restingRange(stageSize, contentSize, covered);
  if (delta > 0) return Math.min(position + delta, Math.max(position, high)) - position;
  return Math.max(position + delta, Math.min(position, low)) - position;
}

// A pointer pushed on past the desktop's edge slides the view, so a row at the very edge comes
// away from the phone's edge. It goes at most this share of the visible stage past where the view
// rests, and never less than the minimum.
const EDGE_PUSH_SHARE = 0.2;
const EDGE_PUSH_MIN_PX = 48;

/**
 * How far one axis may slide for a push of `push` stage px. The desktop's edge may come at most the
 * limit in from the visible edge, so an axis already showing that much margin, such as a fitted
 * desktop with room above and below, does not move at all.
 */
function pushAxis(push, position, stageSize, contentSize, covered) {
  const { low, high } = restingRange(stageSize, contentSize, covered);
  const visible = stageSize - covered;
  const limit = Math.max(EDGE_PUSH_MIN_PX, visible * EDGE_PUSH_SHARE);
  // A view already further out, such as one moved with two fingers, is never pulled back.
  if (push > 0) {
    return Math.max(position, Math.min(position + push, Math.max(high, limit))) - position;
  }
  if (push < 0) {
    const farthest = Math.min(low, visible - contentSize - limit);
    return Math.min(position, Math.max(position + push, farthest)) - position;
  }
  return 0;
}

/** How far a point must move to sit at least `margin` inside one stage axis. */
function moveInside(point, start, size, margin) {
  const inset = Math.min(margin, size / 2);
  return clamp(point, start + inset, start + size - inset) - point;
}

export function createRemoteView({ stage, screen, rfb, onChange, onKeyboardClosed }) {
  const targetStyles = TARGET_STYLES.map((name) => [name, screen.style[name]]);
  // A scale of 0 means "stay at fit", so fit follows the stage as it changes. A `fitShare` under 1
  // is a pinch below fit, which follows the stage the same way. Zooms in stay absolute.
  const state = { scale: 0, fitShare: 1, centerX: 0, centerY: 0, free: false };
  let view = { fit: 1, scale: 1, width: 0, height: 0, x: 0, y: 0 };
  let desktop = null;
  // Survives a moment with no stage, so a resolution change during it is still seen.
  let lastDesktop = null;
  let canvas = null;
  let wrapper = null;
  let wrapperOverflow = "";
  let stageWidth = null;
  let stageHeight = null;
  let fullHeight = 0;
  let coveredBottom = 0;
  let keyboardOpen = false;
  // Set once the host reports the keyboard. From then on height alone means nothing, so a
  // split-screen divider cannot look like a keyboard.
  let keyboardReported = false;
  let keyboardResizedStage = false;
  let savedView = null;
  // A view to return to once the desktop has a size.
  let pendingRestore = null;
  // The keyboard closed but the stage has not grown back yet.
  let restorePending = false;
  let settleUntil = 0;
  let detached = false;
  // A fitted view an edge push slid, which the person never moved: it rests again when the stage
  // or what covers it changes, instead of staying where only the push left it.
  let pushedOnly = false;

  const stageObserver =
    typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => refresh());
  const canvasObserver =
    typeof MutationObserver === "undefined" ? null : new MutationObserver(() => refresh());

  // noVNC adds its wrapper and canvas after construction, so they are looked up on every apply.
  function adoptCanvas() {
    const found = screen.querySelector("canvas");
    if (!found || found === canvas) return;
    canvas = found;
    wrapper = found.parentElement;
    wrapperOverflow = wrapper.style.overflow;
    // Fractional sizes must never produce scrollbars, nor room for a focus to scroll. noVNC keeps
    // this value when it re-measures. A browser without clip keeps hidden.
    wrapper.style.overflow = "hidden";
    wrapper.style.overflow = "clip";
    canvasObserver?.observe(found, { attributes: true, attributeFilter: ["width", "height"] });
  }

  const coveredPx = (box) =>
    Math.min(
      coveredBottom,
      Math.max(box.height * MAX_COVERED_SHARE, Math.min(MIN_COVERED_PX, box.height)),
    );

  // What the keyboard keeps to return to. A fitted view only an edge push slid comes back resting.
  const stateToKeep = () => ({ ...state, free: state.free && !pushedOnly });

  function dropSavedView() {
    savedView = null;
    restorePending = false;
  }

  function restoreSavedView() {
    const saved = savedView;
    dropSavedView();
    if (!saved) return false;
    Object.assign(state, saved);
    return true;
  }

  /**
   * With a reported keyboard, height only says when the stage has grown back. Android's Back can
   * dismiss the keyboard and leave the field focused, so growing back also counts as closing.
   */
  function trackReportedKeyboard(box, heightChanged) {
    const shrink = fullHeight - box.height;
    if (keyboardOpen && shrink > KEYBOARD_SHRINK_PX) keyboardResizedStage = true;
    if (keyboardOpen && keyboardResizedStage && shrink <= KEYBOARD_CLOSED_PX) {
      keyboardOpen = false;
      keyboardResizedStage = false;
      return { keyboardOpened: false, restored: restoreSavedView(), closed: true };
    }
    if (restorePending && shrink <= KEYBOARD_CLOSED_PX) {
      return { keyboardOpened: false, restored: restoreSavedView(), closed: false };
    }
    return { keyboardOpened: keyboardOpen && heightChanged, restored: false, closed: false };
  }

  /** The fallback for a host that never reports the keyboard, such as an older app. */
  function trackKeyboardByHeight(box) {
    const shrink = fullHeight - box.height;
    if (!keyboardOpen && shrink > KEYBOARD_SHRINK_PX) {
      keyboardOpen = true;
      savedView ??= stateToKeep();
      return { keyboardOpened: true, restored: false, closed: false };
    }
    if (keyboardOpen && shrink <= KEYBOARD_CLOSED_PX) {
      keyboardOpen = false;
      return { keyboardOpened: false, restored: restoreSavedView(), closed: true };
    }
    return NO_KEYBOARD_CHANGE;
  }

  /** Compares against the tallest height at this width, because keyboards animate open. */
  function trackKeyboard(box) {
    const heightChanged = box.height !== stageHeight;
    stageHeight = box.height;
    if (box.width !== stageWidth) {
      settleUntil = stageWidth === null ? 0 : Date.now() + ROTATION_SETTLE_MS;
      stageWidth = box.width;
      fullHeight = box.height;
      if (!keyboardReported) keyboardOpen = false;
      keyboardResizedStage = false;
      dropSavedView();
      return NO_KEYBOARD_CHANGE;
    }
    if (Date.now() < settleUntil) {
      fullHeight = box.height;
      return NO_KEYBOARD_CHANGE;
    }
    fullHeight = Math.max(fullHeight, box.height);
    return keyboardReported
      ? trackReportedKeyboard(box, heightChanged)
      : trackKeyboardByHeight(box);
  }

  /** A new remote resolution makes the old zoom and center meaningless, so the view refits. */
  function trackDesktop(next) {
    const previous = lastDesktop;
    desktop = next;
    if (!next) return null;
    lastDesktop = next;
    if (!previous || (previous.width === next.width && previous.height === next.height)) {
      return null;
    }
    dropSavedView();
    state.scale = 0;
    state.fitShare = 1;
    state.free = false;
    state.centerX = next.width / 2;
    state.centerY = next.height / 2;
    return { from: previous, to: next };
  }

  /**
   * Keeps an applied scale in the form that follows the stage: below fit as a share of fit, at fit
   * as 0, and above fit as itself.
   */
  function keepScale(scale, fit) {
    if (scale < fit / FIT_TOLERANCE) {
      state.scale = 0;
      state.fitShare = Math.max(MIN_FIT_SHARE, scale / fit);
      return;
    }
    state.fitShare = 1;
    state.scale = scale <= fit * FIT_TOLERANCE ? 0 : scale;
  }

  function centerDesktop() {
    state.free = false;
    pushedOnly = false;
    if (!desktop) return;
    state.centerX = desktop.width / 2;
    state.centerY = desktop.height / 2;
  }

  /**
   * Every position here is measured from the stage's corner, so the stage must never scroll. Its
   * CSS clips it, but a browser without overflow: clip still scrolls it when noVNC focuses the
   * canvas, which would leave the pointer drawn off the remote mouse.
   */
  function resetStageScroll() {
    if (!stage.scrollLeft && !stage.scrollTop) return false;
    stage.scrollLeft = 0;
    stage.scrollTop = 0;
    return true;
  }

  function apply({
    notify = true,
    covered = false,
    keyboardOpened = false,
    restored = false,
  } = {}) {
    resetStageScroll();
    adoptCanvas();
    const box = stage.getBoundingClientRect();
    const hasStage = box.width > 0 && box.height > 0;
    const resized = hasStage && (box.width !== stageWidth || box.height !== stageHeight);
    const rotated = hasStage && stageWidth !== null && box.width !== stageWidth;
    const keyboard = hasStage ? trackKeyboard(box) : NO_KEYBOARD_CHANGE;
    // A reconnecting screen has a new canvas with no size yet. It keeps the view it had.
    const size =
      canvas?.width > 0 && canvas.height > 0
        ? { width: canvas.width, height: canvas.height }
        : canvas
          ? lastDesktop
          : null;
    const desktopChange = trackDesktop(hasStage ? size : null);
    // A view pinched below fit starts the new shape at fit, as a zoom the new shape swallowed does.
    if (rotated) state.fitShare = 1;
    // An offset chosen for the old shape means nothing at the new fit.
    if (rotated && state.scale === 0) centerDesktop();
    if (pushedOnly && state.scale === 0 && (resized || covered || keyboardOpened)) centerDesktop();
    if (desktop && pendingRestore) {
      const { scale, ...position } = pendingRestore;
      pendingRestore = null;
      Object.assign(state, position);
      state.scale = scale;
      state.fitShare = 1;
      // A saved scale under this stage's fit is a zoom-in kept from a stage with a smaller fit, such
      // as the phone the other way up before Android reloaded the page. A zoom the new shape has
      // swallowed is simply fit, as on a rotation.
      if (scale > 0 && scale < fitScale(box, desktop) / FIT_TOLERANCE) {
        state.scale = 0;
        centerDesktop();
      }
    }
    if (desktop) {
      const place = () =>
        computeView({ stage: box, desktop, ...state, coveredBottom: coveredPx(box) });
      view = place();
      // A zoom the new shape has swallowed is simply fit.
      if (rotated && state.scale > 0 && view.scale <= view.fit * FIT_TOLERANCE) {
        state.scale = 0;
        centerDesktop();
        view = place();
      }
      keepScale(view.scale, view.fit);
      state.centerX = (box.width / 2 - view.x) / view.scale;
      state.centerY = (box.height / 2 - view.y) / view.scale;
    } else {
      view = { fit: 1, scale: 1, width: box.width, height: box.height, x: 0, y: 0 };
    }
    // Pinned here because the translate is measured from the stage's corner.
    screen.style.position = "absolute";
    screen.style.left = "0";
    screen.style.top = "0";
    screen.style.width = `${view.width}px`;
    screen.style.height = `${view.height}px`;
    screen.style.transform = `translate(${view.x}px, ${view.y}px)`;
    rfb.scaleViewport = true;
    if (notify) {
      onChange?.(view, {
        keyboardOpened: keyboardOpened || keyboard.keyboardOpened,
        restored: restored || keyboard.restored,
        covered,
        desktopChange,
        resized,
      });
    }
    // Only height saw this close, so the host's own keyboard signal never fired.
    if (keyboard.closed) onKeyboardClosed?.();
  }

  function refresh() {
    if (!detached) apply();
  }

  function unscrollStage() {
    if (resetStageScroll()) refresh();
  }

  function toDesktop(clientX, clientY) {
    const box = stage.getBoundingClientRect();
    const x = (clientX - box.left - view.x) / view.scale;
    const y = (clientY - box.top - view.y) / view.scale;
    if (!desktop) return { x, y };
    return { x: clamp(x, 0, desktop.width - 1), y: clamp(y, 0, desktop.height - 1) };
  }

  function toClient(desktopX, desktopY) {
    const box = stage.getBoundingClientRect();
    return {
      x: box.left + view.x + desktopX * view.scale,
      y: box.top + view.y + desktopY * view.scale,
    };
  }

  /**
   * `belowFit` is a pinch, which may shrink the desktop to MIN_FIT_SHARE of fit and keeps it under
   * the fingers all the way through fit. Without it, as for the zoom buttons, a zoom out stops at
   * fit and rests there centred, and a view already below fit can only zoom in.
   */
  function zoomAt(factor, clientX, clientY, { belowFit = false } = {}) {
    if (detached || !desktop || !Number.isFinite(factor) || factor <= 0) return;
    const box = stage.getBoundingClientRect();
    const lowest = belowFit ? view.fit * MIN_FIT_SHARE : Math.min(view.fit, view.scale);
    const scale = clamp(view.scale * factor, lowest, Math.max(view.fit, MAX_SCALE));
    if (scale === view.scale) return;
    const reachesFit = scale <= view.fit * FIT_TOLERANCE && scale >= view.fit / FIT_TOLERANCE;
    if (reachesFit && !belowFit) {
      state.scale = 0;
      state.fitShare = 1;
      centerDesktop();
      apply();
      return;
    }
    // Over the empty area, the nearest desktop point stays put, so zooming in never pushes the
    // desktop away from the fingers.
    const focusX = clamp((clientX - box.left - view.x) / view.scale, 0, desktop.width);
    const focusY = clamp((clientY - box.top - view.y) / view.scale, 0, desktop.height);
    state.free = true;
    pushedOnly = false;
    keepScale(scale, view.fit);
    state.centerX = focusX + (box.width / 2 - (view.x + focusX * view.scale)) / scale;
    state.centerY = focusY + (box.height / 2 - (view.y + focusY * view.scale)) / scale;
    apply();
  }

  function zoomAtCenter(factor) {
    const box = stage.getBoundingClientRect();
    zoomAt(factor, box.left + box.width / 2, box.top + box.height / 2);
  }

  function moveView(dx, dy, free) {
    if (detached || !desktop) return;
    const next = {
      ...state,
      free,
      centerX: state.centerX - dx / view.scale,
      centerY: state.centerY - dy / view.scale,
    };
    const box = stage.getBoundingClientRect();
    const placed = computeView({ stage: box, desktop, ...next, coveredBottom: coveredPx(box) });
    // Nothing to move, so noVNC is not asked to rescale for it.
    if (placed.x === view.x && placed.y === view.y) return;
    Object.assign(state, next);
    apply();
  }

  /** The person moving the view, which may take it past the stage edges. */
  function panBy(dx, dy) {
    moveView(dx, dy, true);
    pushedOnly = false;
  }

  /** The part of the stage not hidden by floating controls, in client coordinates. */
  function visibleBox() {
    const box = stage.getBoundingClientRect();
    return {
      left: box.left,
      top: box.top,
      width: box.width,
      height: box.height - coveredPx(box),
    };
  }

  function keepVisible(clientX, clientY, margin = DEFAULT_VISIBLE_MARGIN_PX) {
    if (detached) return;
    const box = visibleBox();
    const stageBox = stage.getBoundingClientRect();
    const dx = followAxis(
      moveInside(clientX, box.left, box.width, margin),
      view.x,
      stageBox.width,
      view.width,
      0,
    );
    const dy = followAxis(
      moveInside(clientY, box.top, box.height, margin),
      view.y,
      stageBox.height,
      view.height,
      coveredPx(stageBox),
    );
    if (dx !== 0 || dy !== 0) moveView(dx, dy, state.free);
  }

  /**
   * Slides the view by what a pointer pushed past the desktop's edge, in stage px: a push to the
   * left moves the desktop right. Limited, so the desktop never runs far from where it rests.
   */
  function pushPastEdge(dx, dy) {
    if (detached || !desktop || (!dx && !dy)) return;
    const stageBox = stage.getBoundingClientRect();
    const moveX = pushAxis(dx, view.x, stageBox.width, view.width, 0);
    const moveY = pushAxis(dy, view.y, stageBox.height, view.height, coveredPx(stageBox));
    if (moveX === 0 && moveY === 0) return;
    const movedByPerson = state.free;
    moveView(moveX, moveY, true);
    if (!movedByPerson) pushedOnly = true;
  }

  /** Fills the stage and centers, wherever the person had moved the view. */
  function fit() {
    if (detached) return;
    dropSavedView();
    state.scale = 0;
    state.fitShare = 1;
    centerDesktop();
    apply();
  }

  /** The zoom and position, in desktop terms, so they can outlive this page. */
  function snapshot() {
    // The app keeps only these fields, and a scale alone cannot say which stage's fit it was
    // under, so a scale below fit is never saved. A view pinched below fit is saved as the fit a
    // reload brings it back to.
    const size = desktop ?? lastDesktop;
    if (state.fitShare < 1 && size) {
      return { scale: 0, centerX: size.width / 2, centerY: size.height / 2, free: false };
    }
    const { scale, centerX, centerY, free } = state;
    // Only an edge push moved it: a page brought back rests where the view would.
    return { scale, centerX, centerY, free: free && !pushedOnly };
  }

  function restore(saved) {
    if (detached || !saved || typeof saved.free !== "boolean") return;
    const { scale, centerX, centerY, free } = saved;
    if (![scale, centerX, centerY].every(Number.isFinite) || scale < 0) return;
    pendingRestore = { scale, centerX, centerY, free };
    pushedOnly = false;
    apply({ restored: true });
  }

  /** How much of the stage's bottom the host's floating controls cover. */
  function setCoveredBottom(px) {
    if (detached) return;
    const next = Number.isFinite(px) ? Math.max(0, px) : 0;
    if (next === coveredBottom) return;
    coveredBottom = next;
    apply({ covered: next > 0 });
  }

  /** The host's real keyboard signal. The first call turns off the height fallback for good. */
  function setKeyboardOpen(open) {
    if (detached) return;
    keyboardReported = true;
    if (open === keyboardOpen) return;
    keyboardOpen = open;
    keyboardResizedStage = false;
    if (open) {
      restorePending = false;
      savedView ??= stateToKeep();
      apply({ keyboardOpened: true });
      return;
    }
    if (!savedView) return;
    // Restoring into a stage the keyboard is still leaving would misplace the view and pointer.
    if (fullHeight - stage.getBoundingClientRect().height > KEYBOARD_CLOSED_PX) {
      restorePending = true;
      return;
    }
    apply({ restored: restoreSavedView() });
  }

  function detach() {
    if (detached) return;
    detached = true;
    stageObserver?.disconnect();
    canvasObserver?.disconnect();
    stage.removeEventListener?.("scroll", unscrollStage);
    rfb.removeEventListener?.("connect", refresh);
    for (const [name, value] of targetStyles) screen.style[name] = value;
    if (wrapper) wrapper.style.overflow = wrapperOverflow;
    rfb.scaleViewport = true;
  }

  stageObserver?.observe(stage);
  stage.addEventListener?.("scroll", unscrollStage);
  rfb.addEventListener?.("connect", refresh);
  // Silent, because a host's callback may use the view this call has not returned yet.
  apply({ notify: false });

  return {
    refresh,
    zoomAt,
    zoomAtCenter,
    panBy,
    keepVisible,
    pushPastEdge,
    fit,
    snapshot,
    restore,
    setCoveredBottom,
    setKeyboardOpen,
    /** Zoomed in, or pinched below fit: anything but fit. */
    isZoomed: () => state.scale > 0 || state.fitShare < 1,
    /** The person moved the view from where it would rest. */
    isMoved: () => state.free,
    placement: () => ({ ...view }),
    visibleBox,
    toClient,
    toDesktop,
    detach,
  };
}
