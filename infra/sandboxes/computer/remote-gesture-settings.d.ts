import type { GestureSettings } from "./remote-gestures.js";

export const GESTURE_SETTINGS: Readonly<{
  STORAGE_KEY: "rakazo.screen.gestures.v2";
  /** Read only when nothing is saved under STORAGE_KEY. Its 80 px gap gives way to the default. */
  LEGACY_STORAGE_KEY: "rakazo.screen.gestures";
  LEGACY_DEFAULT_GAP_PX: 80;
  GAP_MIN_PX: 40;
  GAP_MAX_PX: 200;
  GAP_STEP_PX: 4;
}>;

export const DEFAULT_GESTURE_SETTINGS: Readonly<GestureSettings>;

/** A gap on the slider's steps and inside its range, or null for anything that is not a number. */
export function clampGap(px: unknown): number | null;

/** Keeps each valid field of `value` and takes the rest from `fallback`. */
export function normalizeGestureSettings(
  value: unknown,
  fallback?: GestureSettings,
): Readonly<GestureSettings>;

export type GestureSettingsStore = {
  get(): Readonly<GestureSettings>;
  /** Changes the given fields. Invalid ones keep their current value. */
  set(change: Partial<GestureSettings>): Readonly<GestureSettings>;
  /** Calls `listener` with the new settings on every change. Returns the function that stops it. */
  subscribe(listener: (settings: Readonly<GestureSettings>) => void): () => void;
};

/**
 * Runs the Scroll settings panel: the choice of what scrolls, whether close fingers can pinch to
 * zoom, the gap slider, Reset, and a strip
 * that draws the gap at its real size. Each two-finger landing on the strip sets the gap to the
 * average of the last five, with headroom. `detach` removes it.
 */
export function attachGestureSettingsPanel(options: {
  /** Holds the controls, each marked with `data-scroll`. */
  panel: unknown;
  settings: GestureSettingsStore;
  /** Told the current choices as `data-scroll-with` and `data-close-pinch`, so Help can follow them. */
  root?: { setAttribute(name: string, value: string): void } | null;
}): { detach(): void };

/**
 * Tells the frame's parent each change as `rakazoScreenGestures`, says it can take them back with
 * `rakazoScreenGesturesSupported`, and applies a `rakazoScreenGesturesRestore` from the parent
 * without telling it back. Does nothing on a page with no parent.
 */
export function attachGestureSettingsMemory(
  settings: GestureSettingsStore,
  options?: { windowTarget?: unknown; parentTarget?: unknown },
): { detach(): void };

/**
 * Loads the saved settings once, falling back to those saved under the legacy key. Every change is
 * saved and applies at once.
 */
export function createGestureSettings(options?: {
  /** Defaults to the page's localStorage. Reading it may throw. */
  storage?: () => {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  } | null;
}): GestureSettingsStore;
