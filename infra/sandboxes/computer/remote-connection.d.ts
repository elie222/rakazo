import type { RemoteView } from "./remote-view.js";

/**
 * Stands in for a noVNC RFB object and replaces the real one when its connection drops, so a phone
 * switching apps comes back without anyone noticing. `disconnect` fires for each drop, so held
 * input can be released. `reconnecting` fires once when a working screen starts reconnecting,
 * and is over at the next `connect`. `connectionlost` fires only once reconnecting has really
 * failed.
 */
export function createResilientRfb<T extends object>(options: {
  RFB: new (target: never, url: string) => T;
  target: unknown;
  url: string;
  documentTarget?: unknown;
  windowTarget?: unknown;
}): T & {
  addEventListener(type: string, listener: (event: CustomEvent) => void): void;
  removeEventListener(type: string, listener: (event: CustomEvent) => void): void;
  disconnect(): void;
};

/**
 * Tells the app (`rakazoHostBarSupported`) that this page can lay itself out under the app's top
 * bar, then does so once the app says how much of the row Exit control and More take
 * (`{side: "top", left, right, height}`), or, for its rail in landscape, the rail's width and how
 * far down the app's controls reach (`{side: "right", width, top}`). A bar with no height, or a
 * rail with no width, turns it off. The app's More asks to zoom (`rakazoHostBarZoom`), which reaches
 * `onZoom`; `setZoomable` tells the app (`rakazoHostBarZoomable`) whether zoom works right now.
 * The screen's buttons with no room in the bar move into More: the page marks them on `root`
 * (`data-host-bar-moved`) and tells the app, when that changes, which moved, which of those are
 * on and how many columns the rail has (`rakazoHostBarMoved: {buttons, pressed, columns}`,
 * `pressed` from `setPressed`). More asks for a moved button's action (`rakazoHostBarAction`),
 * which reaches `onAction`, and says while it is open (`rakazoHostBarMoreOpen`), which keeps its
 * rows there. With a mouse the app's controls are a dark column on the right
 * (`{side: "right", width, top, bottom, desktop: true}`), with Hide controls `bottom` px up from its
 * foot and zoom in and out among the page's buttons in it; `hidden: true` hides the column, and the
 * page then takes the full width and shows none of its buttons. It says it can do the column
 * (`rakazoHostBarDesktop: true`, in the same message), which a page from before the column never
 * says. `buttons` are the page's own buttons in the bar, without zoom: a phone's keyboard, Keys,
 * Scroll settings, Touch mode, Fit and Help unless it says otherwise. The first mouse or touchpad
 * move with no button held on the page, or the end of its first press, tells the app once
 * (`rakazoPointerMouse: true`), so a touchscreen laptop's browser that takes itself for a phone
 * still gets the column; it is only watched, with passive capture listeners, and never handled.
 */
export function attachHostBar(
  root: unknown,
  options?: {
    windowTarget?: unknown;
    parentTarget?: unknown;
    buttons?: readonly string[];
    onZoom?: (direction: "in" | "out") => void;
    onAction?: (button: HostBarButton) => void;
  },
): {
  setZoomable(zoomable: boolean): void;
  setPressed(pressed: readonly HostBarButton[]): void;
  detach(): void;
};

/** The screen's buttons that can move into the app's More. */
export type HostBarButton = "scroll" | "help" | "fit" | "touch" | "keys" | "zoom-in" | "zoom-out";

/** Keeps the app told of this view's zoom and position, and restores them when it asks. */
export function attachViewMemory(
  view: Pick<RemoteView, "snapshot" | "restore">,
  options?: { windowTarget?: unknown; parentTarget?: unknown },
): { changed(): void; detach(): void };
