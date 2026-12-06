import type { RemoteKeys } from "./remote-keys.js";
import type { RemoteTrackpad } from "./remote-trackpad.js";
import type { RemoteView } from "./remote-view.js";

/** Runs the dock inside `root`. `detach` removes it. */
export function attachRemoteDock(options: {
  /** Holds the controls, each marked with `data-dock`. */
  root: unknown;
  view: Pick<RemoteView, "fit" | "setCoveredBottom" | "zoomAt" | "zoomAtCenter">;
  /** Null for a mouse. The zoom controls are disabled while the person uses direct touch. */
  trackpad?: Pick<
    RemoteTrackpad,
    "isEnabled" | "isDirectTouch" | "pointerClient" | "setEnabled" | "subscribe" | "suppressTaps"
  > | null;
  /** Shows Keys. Null leaves it out. */
  keys?: Pick<RemoteKeys, "modifierHeld" | "stopRepeat" | "subscribe"> | null;
  touch?: boolean;
  /** The native app has its own Keyboard button. */
  nativeKeys?: boolean;
  /** Told whether zoom works, at once and whenever that changes. */
  onZoomableChange?: ((zoomable: boolean) => void) | null;
  /** Told which of Keys, Scroll settings, Help and Touch mode are on, at once and whenever that may change. */
  onPressedChange?: ((pressed: Array<"keys" | "scroll" | "help" | "touch">) => void) | null;
}): {
  detach(): void;
  /** Zooms as the dock's own buttons do, and does nothing while they are disabled. */
  zoom(direction: "in" | "out"): void;
  /**
   * Does what Scroll settings, Help, Fit, Touch mode, Keys, Zoom in or Zoom out does, and nothing
   * while it is disabled.
   */
  press(name: "scroll" | "help" | "fit" | "touch" | "keys" | "zoom-in" | "zoom-out"): void;
};
