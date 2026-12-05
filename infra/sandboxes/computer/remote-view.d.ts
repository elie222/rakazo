export type RemoteViewPlacement = {
  fit: number;
  scale: number;
  width: number;
  height: number;
  x: number;
  y: number;
};

/** The most of the stage the Keys panel may cover. embed.html holds the panel to this limit. */
export const MAX_COVERED_SHARE: number;

/** The smallest a pinch may make the desktop, as a share of fit. */
export const MIN_FIT_SHARE: number;

export function computeView(input: {
  stage: { width: number; height: number };
  desktop: { width: number; height: number };
  scale: number;
  /** A view pinched below fit, as a share of fit, no less than MIN_FIT_SHARE. 1 is not below fit. */
  fitShare?: number;
  centerX: number;
  centerY: number;
  /** How much of the stage's bottom floating controls hide. The desktop can pan above it. */
  coveredBottom?: number;
  /** A view the person moved, which may pass the stage edges but keeps some desktop on it. */
  free?: boolean;
}): RemoteViewPlacement;

type DesktopSize = { width: number; height: number };

export type RemoteViewChange = {
  /** A keyboard opened or resized the stage, so the pointer should stay visible. */
  keyboardOpened: boolean;
  /** The view from before the keyboard came back, so the pointer may be off stage. */
  restored: boolean;
  /** Floating controls now cover part of the stage, so the pointer should stay above them. */
  covered: boolean;
  /** The remote resolution changed, and the view refit to it. */
  desktopChange: { from: DesktopSize; to: DesktopSize } | null;
  /** The stage changed size, so the pointer may have been left off stage. */
  resized: boolean;
};

/**
 * A scale alone cannot say which stage's fit it was under, so a view pinched below fit is saved as
 * fit (scale 0, centred, not moved), and a saved scale under the current fit, such as a zoom-in kept
 * from the phone the other way up, comes back as fit, centred.
 */
export type RemoteViewMemory = { scale: number; centerX: number; centerY: number; free: boolean };

export type RemoteViewZoomOptions = {
  /**
   * A pinch: it may shrink the desktop to MIN_FIT_SHARE of fit and keeps the point under the
   * fingers through fit. Without it a zoom out stops at fit and rests there centred, and a view
   * already below fit can only zoom in.
   */
  belowFit?: boolean;
};

export type RemoteView = {
  refresh(): void;
  zoomAt(factor: number, clientX: number, clientY: number, options?: RemoteViewZoomOptions): void;
  /** Zooms as the buttons do, so it stops at fit. */
  zoomAtCenter(factor: number): void;
  panBy(dx: number, dy: number): void;
  keepVisible(clientX: number, clientY: number, margin?: number): void;
  /** Slides the view, within a limit, by how far a pointer was pushed past the desktop's edge. */
  pushPastEdge(dx: number, dy: number): void;
  fit(): void;
  /** The zoom and position in desktop terms. */
  snapshot(): RemoteViewMemory;
  /** Returns to a snapshot, as soon as the desktop has a size. */
  restore(saved: RemoteViewMemory): void;
  /** How much of the stage's bottom the host's floating controls cover. */
  setCoveredBottom(px: number): void;
  /** The host's real keyboard signal. The first call turns off the height fallback. */
  setKeyboardOpen(open: boolean): void;
  /** Zoomed in, or pinched below fit: anything but fit. */
  isZoomed(): boolean;
  /** The person moved the view from where it would rest. */
  isMoved(): boolean;
  placement(): RemoteViewPlacement;
  /** The part of the stage not hidden by floating controls, in client coordinates. */
  visibleBox(): { left: number; top: number; width: number; height: number };
  toClient(desktopX: number, desktopY: number): { x: number; y: number };
  toDesktop(clientX: number, clientY: number): { x: number; y: number };
  detach(): void;
};

export function createRemoteView(options: {
  stage: unknown;
  screen: unknown;
  rfb: {
    scaleViewport: boolean;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  /** Not called during creation. */
  onChange?: (view: RemoteViewPlacement, change: RemoteViewChange) => void;
  /** The stage grew back with no keyboard signal, as after Android's Back. */
  onKeyboardClosed?: () => void;
}): RemoteView;
