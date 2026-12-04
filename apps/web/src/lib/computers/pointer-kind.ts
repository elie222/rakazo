import { useSyncExternalStore } from "react";

/**
 * Whether the computer's screen is used by touch. The browser guesses from its device: a
 * touchscreen laptop can say it has only a coarse pointer though a touchpad or mouse is in use.
 * The first mouse or touchpad move or press on this page, here or over the screen as its page
 * says, settles it as a mouse until the page loads again; a finger or a pen after it changes
 * nothing. Nothing is kept, so the next load starts from the browser's guess, as when a mouse was
 * unplugged or the touchscreen turned off.
 */

const COARSE_QUERY = "(pointer: coarse)";
const POINTER_TYPES = ["pointermove", "pointerdown"] as const;
const WATCH = { capture: true, passive: true } as const;

let mouseSeen = false;
let watched: Window | null = null;
const changes = new Set<() => void>();

// Watched in the capture phase and never handled, so every pointer goes on exactly as it was.
const onPointer = (event: PointerEvent) => {
  if (event.pointerType === "mouse") noteMousePointer();
};

function watch() {
  if (mouseSeen || watched || typeof window === "undefined") return;
  watched = window;
  for (const type of POINTER_TYPES) window.addEventListener(type, onPointer, WATCH);
}

function unwatch() {
  for (const type of POINTER_TYPES) watched?.removeEventListener(type, onPointer, WATCH);
  watched = null;
}

/** A mouse or touchpad was used, as the screen's page says for pointers over it. */
export function noteMousePointer(): void {
  if (mouseSeen) return;
  mouseSeen = true;
  unwatch();
  for (const change of [...changes]) change();
}

/** Lays the screen out for touch: the browser says its pointer is coarse and no mouse moved yet. */
export function readTouchLayout(): boolean {
  return !mouseSeen && window.matchMedia?.(COARSE_QUERY).matches === true;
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

/** As on a new page load: no mouse seen yet. */
export function resetPointerKindForTests(): void {
  unwatch();
  mouseSeen = false;
  watch();
  for (const change of [...changes]) change();
}

// From the page's start, so a mouse used before the computer opens counts too.
watch();
