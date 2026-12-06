/**
 * How the person scrolls on a computer's screen with their fingers, kept on this device for every
 * bot and computer. The screen page is framed without its own origin, so it cannot keep them: it
 * reports each change here, and gets them back as soon as it says it can take them.
 */

import { createStoredPreference, readStoredString } from "../preferences/stored-preference";

export const SCREEN_GESTURES_STORAGE_KEY = "rakazo.screenGestures.v2";
// Kept while the screen's default gap was 80 px. The screen reported the whole set on every change,
// so a change of mode alone kept that default, and an 80 px gap there gives way to the new default.
const LEGACY_STORAGE_KEY = "rakazo.screenGestures";
const LEGACY_DEFAULT_GAP_PX = 80;

/** `closePinch` is missing from what a screen built before it reported, and then it keeps its own. */
export type ScreenGestures = { mode: "gap" | "three"; gapPx: number; closePinch?: boolean };

// The screen page's Gap slider and its default.
const GAP_MIN_PX = 40;
const GAP_MAX_PX = 200;
const GAP_STEP_PX = 4;
const DEFAULT_GAP_PX = 120;

/** Settings with a known mode and a gap on the slider, or null for anything else. */
function asScreenGestures(value: unknown): ScreenGestures | null {
  if (!value || typeof value !== "object") return null;
  const { mode, gapPx, closePinch } = value as Record<string, unknown>;
  if (mode !== "gap" && mode !== "three") return null;
  if (typeof gapPx !== "number" || !Number.isFinite(gapPx)) return null;
  const snapped = GAP_MIN_PX + Math.round((gapPx - GAP_MIN_PX) / GAP_STEP_PX) * GAP_STEP_PX;
  const gestures: ScreenGestures = {
    mode,
    gapPx: Math.min(GAP_MAX_PX, Math.max(GAP_MIN_PX, snapped)),
  };
  if (typeof closePinch === "boolean") gestures.closePinch = closePinch;
  return gestures;
}

function parseKept(raw: string | null): ScreenGestures | null {
  if (!raw) return null;
  try {
    return asScreenGestures(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** What was kept under the legacy key, with its old default gap moved to the new one. */
function legacyScreenGestures(): ScreenGestures | null {
  const kept = parseKept(readStoredString(LEGACY_STORAGE_KEY));
  if (kept?.gapPx !== LEGACY_DEFAULT_GAP_PX) return kept;
  return { ...kept, gapPx: DEFAULT_GAP_PX };
}

/** Nothing kept means the screen page keeps its own, or its defaults. */
export const screenGesturesPreference = createStoredPreference<ScreenGestures | null>({
  key: SCREEN_GESTURES_STORAGE_KEY,
  parse: (raw) => (raw ? parseKept(raw) : legacyScreenGestures()),
  serialize: (value) => (value ? JSON.stringify(value) : null),
});

/** The settings a framed screen reported, or null for any other message. */
export function screenGesturesMessage(data: unknown): ScreenGestures | null {
  if (!data || typeof data !== "object") return null;
  return asScreenGestures((data as Record<string, unknown>).rakazoScreenGestures);
}

/**
 * Answers a framed screen's message about its Scroll settings: keeps a change it reports, and
 * gives it the kept ones when it says it can take them. Returns whether the message was one of
 * these. The caller checks that the message came from that frame.
 */
export function answerScreenGestures(
  data: unknown,
  frame: Pick<Window, "postMessage"> | null | undefined,
): boolean {
  if (!data || typeof data !== "object") return false;
  if ((data as Record<string, unknown>).rakazoScreenGesturesSupported === true) {
    const kept = screenGesturesPreference.get();
    if (kept) frame?.postMessage({ rakazoScreenGesturesRestore: kept }, "*");
    return true;
  }
  const reported = screenGesturesMessage(data);
  if (!reported) return false;
  // A screen built before `closePinch` leaves out the one a newer screen chose, which stays kept.
  const kept = screenGesturesPreference.get()?.closePinch;
  const keepClosePinch = reported.closePinch === undefined && kept !== undefined;
  screenGesturesPreference.set(keepClosePinch ? { ...reported, closePinch: kept } : reported);
  return true;
}
