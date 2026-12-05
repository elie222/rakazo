import { useSyncExternalStore } from "react";

/**
 * Whether the computer's screen is used by touch. The browser guesses from its device: a
 * touchscreen laptop can say it has only a coarse pointer though a touchpad or mouse is in use.
 * The first mouse or touchpad move with no button held on this page, or the end of its first
 * press, here or over the screen as its page says, settles it as a mouse for the rest of this
 * browser tab's session, through reloads, so a reload does not show the phone's layout first; a
 * finger or a pen after it changes nothing. A press is never watched, so the layout never moves
 * under a press that is still held. Only the tab keeps it: a new tab or window starts from the
 * browser's guess, as when a mouse was unplugged or the touchscreen turned off.
 */

const COARSE_QUERY = "(pointer: coarse)";
const POINTER_TYPES = ["pointermove", "pointerup"] as const;
const WATCH = { capture: true, passive: true } as const;

const MOUSE_SEEN_KEY = "rakazo.pointerMouse";

function tabSession(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    // Storage the browser refuses, as in some private windows, only means the guess comes first.
    return null;
  }
}

function readMouseSeen(): boolean {
  try {
    return tabSession()?.getItem(MOUSE_SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

let mouseSeen = readMouseSeen();
let watched: Window | null = null;
let pressEnded: ReturnType<typeof setTimeout> | null = null;
const changes = new Set<() => void>();

// Watched in the capture phase and never handled, so every pointer goes on exactly as it was. A
// move with a button held belongs to a press or a drag. At the end of a press the layout waits for
// the click that follows it in the same turn, so the click lands on what was pressed.
const onPointer = (event: PointerEvent) => {
  if (event.pointerType !== "mouse") return;
  if (event.type === "pointerup") {
    pressEnded ??= setTimeout(noteMousePointer, 0);
    return;
  }
  if (event.buttons === 0) noteMousePointer();
};

function watch() {
  if (mouseSeen || watched || typeof window === "undefined") return;
  watched = window;
  for (const type of POINTER_TYPES) window.addEventListener(type, onPointer, WATCH);
}

function unwatch() {
  for (const type of POINTER_TYPES) watched?.removeEventListener(type, onPointer, WATCH);
  watched = null;
  if (pressEnded !== null) clearTimeout(pressEnded);
  pressEnded = null;
}

/** A mouse or touchpad was used, as the screen's page says for pointers over it. */
export function noteMousePointer(): void {
  if (mouseSeen) return;
  mouseSeen = true;
  try {
    tabSession()?.setItem(MOUSE_SEEN_KEY, "1");
  } catch {
    // Kept for this page's life only.
  }
  unwatch();
  for (const change of [...changes]) change();
}

const coarse = () => window.matchMedia?.(COARSE_QUERY).matches === true;

/** Lays the screen out for touch: the browser says its pointer is coarse and no mouse moved yet. */
export function readTouchLayout(): boolean {
  return !mouseSeen && coarse();
}

/**
 * The browser runs on a phone's or a tablet's own system, which sleeps its screen and can throw
 * away a page in the background whatever pointer is plugged in. An iPad asks for a Mac's pages, so
 * it is told by its touch screen, which no Mac has.
 */
function onPhoneSystem(): boolean {
  const nav = navigator as Navigator & { userAgentData?: { mobile?: unknown } };
  if (nav.userAgentData?.mobile === true) return true;
  const agent = nav.userAgent ?? "";
  if (/Android|iPhone|iPad|iPod/i.test(agent)) return true;
  return /Macintosh/.test(agent) && (nav.maxTouchPoints ?? 0) > 1;
}

/**
 * Treated as a phone for its screen's sleep and its background pages: the browser says its pointer
 * is coarse, and it runs on a phone's system or no mouse moved yet. A phone with a mouse plugged in
 * is laid out for the mouse, but stays a phone here; a touchscreen laptop becomes a computer once
 * its touchpad or mouse is used.
 */
export function readPhoneDevice(): boolean {
  return coarse() && (!mouseSeen || onPhoneSystem());
}

function subscribe(onChange: () => void) {
  watch();
  const media = window.matchMedia(COARSE_QUERY);
  media.addEventListener("change", onChange);
  changes.add(onChange);
  return () => {
    media.removeEventListener("change", onChange);
    changes.delete(onChange);
  };
}

/** {@link readTouchLayout}, following the browser's guess until a mouse settles it. */
export function useTouchLayout(): boolean {
  return useSyncExternalStore(subscribe, readTouchLayout, () => false);
}

/** {@link readPhoneDevice}, following the browser's guess and the first mouse. */
export function usePhoneDevice(): boolean {
  return useSyncExternalStore(subscribe, readPhoneDevice, () => false);
}

/** As on a new page load in a new tab, or with `keepTab` in the same tab: no mouse seen yet. */
export function resetPointerKindForTests({ keepTab = false }: { keepTab?: boolean } = {}): void {
  unwatch();
  if (!keepTab) tabSession()?.removeItem(MOUSE_SEEN_KEY);
  mouseSeen = readMouseSeen();
  watch();
  for (const change of [...changes]) change();
}

// From the page's start, so a mouse used before the computer opens counts too.
watch();
