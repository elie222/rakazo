import type { GestureSettings } from "./remote-gestures.js";
import type { RemoteView, RemoteViewChange } from "./remote-view.js";

/**
 * Runs `fn` with the person's modifiers held. With `shift`, Shift must also be down during `fn`,
 * and a Shift the person holds must still be held afterward.
 */
export type PointerModifiers = (fn: () => void, hold?: { shift?: boolean }) => void;

/** One multi-step gesture. `run` wraps each step with the modifiers it started with. */
export type PointerModifierGesture = { run: PointerModifiers; end(): void };

export type RemoteTrackpad = {
  setEnabled(on: boolean): void;
  isEnabled(): boolean;
  /** True only when the person chose direct touch, not when a mouse took over. */
  isDirectTouch(): boolean;
  /** Where the pointer is on screen, or null until the desktop has a size. */
  pointerClient(): { x: number; y: number } | null;
  /** Calls `listener` when the trackpad turns on or off. Returns the function that stops it. */
  subscribe(listener: () => void): () => void;
  /** Call from the view's onChange, so the pointer follows every view change. */
  viewChanged(change?: Partial<RemoteViewChange>): void;
  /** A dock control just moved. The next touch may be the rest of a tap on it, so it is ignored. */
  suppressTaps(): void;
  detach(): void;
};

export function attachPageLock(documentTarget?: unknown, windowTarget?: unknown): () => void;

export function attachMouseEdgePan(options: {
  view: Pick<RemoteView, "isZoomed" | "isMoved" | "keepVisible">;
  stage: { contains(target: unknown): boolean };
  documentTarget?: unknown;
}): () => void;

/** Watching without control: one finger pans, two fingers zoom and pan, a double tap fits. */
export function attachPreviewGestures(options: {
  stage: unknown;
  view: Pick<RemoteView, "zoomAt" | "panBy" | "fit">;
}): () => void;

export function attachRemoteTrackpad(
  rfb: {
    viewOnly?: boolean;
    sendKey: (keysym: number, code?: string, down?: boolean) => void;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  },
  options: {
    toggle: unknown;
    stage: unknown;
    surface: unknown;
    pointer?: unknown;
    view: RemoteView;
    /** Defaults to calling `fn`, holding Shift itself when asked to. */
    modifiers?: PointerModifiers;
    /**
     * Holds modifiers from before a drag's press. The returned function lifts them. If the keys
     * are released first, `onInterrupt` runs while they are still down, to end the drag.
     */
    holdModifiers?: (onInterrupt: () => void) => () => void;
    /** Starts a two or three finger scroll's modifiers. Defaults to wrapping each step in `modifiers`. */
    scrollModifiers?: () => PointerModifierGesture;
    /** How fingers scroll, read as each gesture lands. Defaults to the recognizer's own. */
    gestureSettings?: () => GestureSettings;
    documentTarget?: unknown;
  },
): RemoteTrackpad;
