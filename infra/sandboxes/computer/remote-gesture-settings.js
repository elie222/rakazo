// How the person scrolls with their fingers, kept per device, and the panel that sets it. Storage
// can be blocked, cleared or hold an old shape, and any of that simply means the defaults. A framed
// page also keeps them with the app, whose copy wins.

import { GESTURE } from "./remote-gestures.js";

export const GESTURE_SETTINGS = Object.freeze({
  STORAGE_KEY: "rakazo.screen.gestures.v2",
  // Settings saved while the default gap was 80 px. Every change saved the whole set, so a change
  // of mode alone kept that default, and an 80 px gap there gives way to the new default.
  LEGACY_STORAGE_KEY: "rakazo.screen.gestures",
  LEGACY_DEFAULT_GAP_PX: 80,
  GAP_MIN_PX: 40,
  GAP_MAX_PX: 200,
  GAP_STEP_PX: 4,
});

export const DEFAULT_GESTURE_SETTINGS = Object.freeze({
  mode: "gap",
  gapPx: GESTURE.TWO_FINGER_GAP_PX,
  // Close fingers that change distance zoom. Off, they always scroll.
  closePinch: true,
});

/** A gap on the slider's steps and inside its range, or null for anything that is not a number. */
export function clampGap(px) {
  if (typeof px !== "number" || !Number.isFinite(px)) return null;
  const { GAP_MIN_PX: min, GAP_MAX_PX: max, GAP_STEP_PX: step } = GESTURE_SETTINGS;
  const snapped = min + Math.round((px - min) / step) * step;
  return Math.min(max, Math.max(min, snapped));
}

/** Keeps each valid field of `value` and takes the rest from `fallback`. */
export function normalizeGestureSettings(value, fallback = DEFAULT_GESTURE_SETTINGS) {
  const mode = value?.mode === "gap" || value?.mode === "three" ? value.mode : fallback.mode;
  const closePinch =
    typeof value?.closePinch === "boolean"
      ? value.closePinch
      : (fallback.closePinch ?? DEFAULT_GESTURE_SETTINGS.closePinch);
  return Object.freeze({ mode, gapPx: clampGap(value?.gapPx) ?? fallback.gapPx, closePinch });
}

// How many of the latest landings on the strip the gap is measured from.
const MEASURED_LANDINGS = 5;
// The gap is this much wider than the person's own landings, so a scroll that lands a little
// wider than usual still lands inside it.
const MEASURED_HEADROOM = 1.25;

/**
 * The Scroll settings panel: what scrolls, and the gap, set on its slider or measured on a strip
 * that draws it as two dots at its real size. Two fingers put on the strip land as they would to
 * scroll, and the gap follows the latest landings. Every change goes to `settings` at once.
 */
export function attachGestureSettingsPanel({ panel, settings, root = null }) {
  if (!panel || !settings) return { detach() {} };

  const part = (name) => panel.querySelector(`[data-scroll="${name}"]`);
  const modes = Array.from(panel.querySelectorAll('[data-scroll="mode"]'));
  const gapSettings = part("gap-settings");
  const closePinch = part("close-pinch");
  const slider = part("gap");
  const gapValue = part("gap-value");
  const strip = part("gap-strip");
  const preview = part("gap-preview");
  const stops = [];
  // Kept for as long as the page is open. A gap set by hand starts them over.
  let landings = [];
  // Two or more fingers are down on the strip, so the next landing waits for every one to lift.
  let landed = false;

  function render(current) {
    for (const radio of modes) radio.checked = radio.value === current.mode;
    gapSettings.hidden = current.mode !== "gap";
    if (closePinch) closePinch.checked = current.closePinch;
    slider.value = String(current.gapPx);
    gapValue.textContent = `${current.gapPx} px`;
    preview.style.width = `${current.gapPx}px`;
    root?.setAttribute("data-scroll-with", current.mode);
    root?.setAttribute("data-close-pinch", current.closePinch ? "on" : "off");
  }

  function setGap(gapPx) {
    landings = [];
    settings.set({ gapPx });
  }

  const fingers = (event) =>
    Array.from(event.touches ?? []).filter((touch) => strip.contains(touch.target));
  // The strip's touches are its own. They lie outside the stage, so neither the computer nor the
  // gestures see them, and this keeps them from scrolling or zooming the page and from making the
  // mouse events that would move focus and close the phone keyboard.
  const keepFromPage = (event) => {
    if (event.cancelable !== false) event.preventDefault();
  };

  /**
   * A landing is the distance between two fingers when the second lands, as the recognizer
   * measures it. One finger, or three at once, is none.
   */
  function onStripTouchStart(event) {
    keepFromPage(event);
    const down = fingers(event);
    if (landed || down.length < 2) return;
    landed = true;
    if (down.length > 2) return;
    const [a, b] = down;
    landings = [...landings, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)];
    landings = landings.slice(-MEASURED_LANDINGS);
    const average = landings.reduce((total, each) => total + each, 0) / landings.length;
    settings.set({ gapPx: clampGap(average * MEASURED_HEADROOM) });
  }

  function onStripTouchEnd(event) {
    keepFromPage(event);
    if (fingers(event).length === 0) landed = false;
  }

  function listen(target, type, listener, options) {
    target.addEventListener(type, listener, options);
    stops.push(() => target.removeEventListener(type, listener, options));
  }

  for (const radio of modes) {
    listen(radio, "change", () => {
      if (radio.checked) settings.set({ mode: radio.value });
    });
  }
  if (closePinch) {
    listen(closePinch, "change", () => settings.set({ closePinch: closePinch.checked }));
  }
  listen(slider, "input", () => setGap(Number(slider.value)));
  listen(part("reset"), "click", () => setGap(DEFAULT_GESTURE_SETTINGS.gapPx));
  const touchOptions = { passive: false };
  listen(strip, "touchstart", onStripTouchStart, touchOptions);
  listen(strip, "touchmove", keepFromPage, touchOptions);
  listen(strip, "touchend", onStripTouchEnd, touchOptions);
  listen(strip, "touchcancel", onStripTouchEnd, touchOptions);
  const stopSettings = settings.subscribe(render);
  render(settings.get());

  return {
    detach() {
      stopSettings();
      for (const stop of stops.splice(0)) stop();
    },
  };
}

/**
 * Keeps the settings with the app that frames this page. A screen framed without its own origin
 * cannot use storage, so the app keeps them for the device and every computer: this page tells it
 * each change, and takes back what the app kept once it hears the page can. Only the frame's parent
 * can give them back, and what it gives is not told back to it as a change.
 */
export function attachGestureSettingsMemory(
  settings,
  { windowTarget = globalThis.window, parentTarget = windowTarget?.parent } = {},
) {
  if (!settings || !windowTarget || !parentTarget || parentTarget === windowTarget) {
    return { detach() {} };
  }
  let restoring = false;
  const tell = (message) => {
    try {
      parentTarget.postMessage(message, "*");
    } catch {
      // A parent that has gone needs no report.
    }
  };
  const stopSettings = settings.subscribe(({ mode, gapPx, closePinch }) => {
    if (!restoring) tell({ rakazoScreenGestures: { mode, gapPx, closePinch } });
  });
  const onMessage = (event) => {
    if (event.source !== parentTarget) return;
    const kept = event.data?.rakazoScreenGesturesRestore;
    if (!kept || typeof kept !== "object") return;
    // Checked and clamped as any change is, and applied at once to the gestures and the panel.
    restoring = true;
    try {
      settings.set(kept);
    } finally {
      restoring = false;
    }
  };
  windowTarget.addEventListener("message", onMessage);
  tell({ rakazoScreenGesturesSupported: true });
  return {
    detach() {
      stopSettings();
      windowTarget.removeEventListener("message", onMessage);
    },
  };
}

export function createGestureSettings({ storage = () => globalThis.localStorage } = {}) {
  const listeners = new Set();
  let current = load();

  function load() {
    try {
      const store = storage();
      const saved = store?.getItem(GESTURE_SETTINGS.STORAGE_KEY);
      if (saved) return normalizeGestureSettings(JSON.parse(saved));
      const legacy = store?.getItem(GESTURE_SETTINGS.LEGACY_STORAGE_KEY);
      const old = legacy ? JSON.parse(legacy) : null;
      const keptDefault = old?.gapPx === GESTURE_SETTINGS.LEGACY_DEFAULT_GAP_PX;
      return normalizeGestureSettings(keptDefault ? { mode: old.mode } : old);
    } catch {
      return DEFAULT_GESTURE_SETTINGS;
    }
  }

  function save() {
    try {
      storage()?.setItem(GESTURE_SETTINGS.STORAGE_KEY, JSON.stringify(current));
    } catch {
      // Unsaved, the choice still holds until the page reloads.
    }
  }

  return {
    get: () => current,
    /** Changes the given fields. Invalid ones keep their current value. */
    set(change) {
      const next = normalizeGestureSettings(change, current);
      const same =
        next.mode === current.mode &&
        next.gapPx === current.gapPx &&
        next.closePinch === current.closePinch;
      if (same) return current;
      current = next;
      save();
      for (const listener of listeners) listener(current);
      return current;
    },
    /** Calls `listener` with the new settings on every change. Returns the function that stops it. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
