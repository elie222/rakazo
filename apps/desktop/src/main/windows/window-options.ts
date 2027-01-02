export const DEFAULT_WARM_WINDOW_TTL_MS = 15 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function warmWindowTtlMs(value: string | undefined) {
  if (value === undefined || value.trim() === "") return DEFAULT_WARM_WINDOW_TTL_MS;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_TIMER_DELAY_MS
    ? parsed
    : DEFAULT_WARM_WINDOW_TTL_MS;
}

// Keep in sync with the web background tokens from @rakazo/ui-tokens (asserted in tests).
// Do not import that package here: desktop packs compiled JS only and ui-tokens is a
// TypeScript source / devDependency.
const DARK_BACKGROUND = "#0A0A0A";
const LIGHT_BACKGROUND = "#FFFFFF";

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** What a window shows before its page paints, when nothing better is known: the system appearance. */
export function systemWindowBackground(systemUsesDarkColors: boolean) {
  return systemUsesDarkColors ? DARK_BACKGROUND : LIGHT_BACKGROUND;
}

/** A page's reported theme color, when it is one a window can use as its background. */
export function paintedBackground(color: string | null | undefined) {
  return color && HEX_COLOR.test(color) ? color : null;
}

/** The background the app's page last painted, and the system appearance and server at the time. */
export type SavedBackground = { color: string; systemUsesDarkColors: boolean; origin?: string };

/** A saved background read back from disk, or null when it is missing or not one. */
export function parseSavedBackground(text: string | null): SavedBackground | null {
  try {
    const value: unknown = JSON.parse(text ?? "null");
    if (typeof value !== "object" || value === null) return null;
    const { color, systemUsesDarkColors, origin } = value as Record<string, unknown>;
    const background = paintedBackground(typeof color === "string" ? color : null);
    if (background === null || typeof systemUsesDarkColors !== "boolean") return null;
    return typeof origin === "string" && origin !== ""
      ? { color: background, systemUsesDarkColors, origin }
      : { color: background, systemUsesDarkColors };
  } catch {
    return null;
  }
}

/** Keeps a saved background only when it came from the same server or predates origin tracking. */
export function serverSavedBackground(
  saved: SavedBackground | null,
  origin: string | null,
): SavedBackground | null {
  if (saved === null) return null;
  if (saved.origin !== undefined && saved.origin !== origin) return null;
  return saved;
}

function isDark(color: string) {
  const [red, green, blue] = [1, 3, 5].map((start) =>
    Number.parseInt(color.slice(start, start + 2), 16),
  ) as [number, number, number];
  return (red * 299 + green * 587 + blue * 114) / 1000 < 128;
}

/**
 * The app window opens in the background its page last painted, so an appearance picked in
 * settings does not flash the system's. A page that matched the system then most likely follows
 * it, so once the system has switched appearance (automatic light and dark, say), so does the
 * window. One that did not match was set in settings and stays.
 */
export function appWindowBackground(saved: SavedBackground | null, systemUsesDarkColors: boolean) {
  if (saved === null) return systemWindowBackground(systemUsesDarkColors);
  const followedSystem = isDark(saved.color) === saved.systemUsesDarkColors;
  return followedSystem && saved.systemUsesDarkColors !== systemUsesDarkColors
    ? systemWindowBackground(systemUsesDarkColors)
    : saved.color;
}

// Match the 52px header bar; native macOS traffic lights stay 14pt tall (radius 7) at any zoom.
const MACOS_TOPBAR_HEIGHT = 52;
const MACOS_WINDOW_BUTTON_RADIUS = 7;

/** Computes macOS traffic light coordinates centered vertically in the zoomed header bar. */
export function macosTrafficLightPosition(zoomFactor = 1) {
  const safeZoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  return {
    x: 16,
    y: Math.max(8, Math.round((MACOS_TOPBAR_HEIGHT * safeZoom) / 2 - MACOS_WINDOW_BUTTON_RADIUS)),
  };
}

/** Max time a hidden-until-painted window waits for ready-to-show before revealing anyway. */
export const WINDOW_REVEAL_FALLBACK_MS = 1_500;

type RevealableWindow = {
  isDestroyed(): boolean;
  isVisible(): boolean;
  show(): void;
  maximize(): void;
  once(event: "ready-to-show" | "show" | "closed", listener: () => void): unknown;
  webContents: { setBackgroundThrottling?(allowed: boolean): void };
};

/** Reveals a hidden-until-painted window on ready-to-show (or fallback) and restores throttling. */
export function attachWindowReveal(
  win: RevealableWindow,
  options: { hidden: boolean; maximized: boolean; onReadyToShow?: () => void },
) {
  if (options.maximized) {
    win.once("show", () => {
      if (!win.isDestroyed()) win.maximize();
    });
  }
  let revealed = false;
  let timer: NodeJS.Timeout | undefined;
  const reveal = () => {
    if (revealed) return;
    revealed = true;
    clearTimeout(timer);
    if (win.isDestroyed()) return;
    win.webContents.setBackgroundThrottling?.(true);
    if (!options.hidden && !win.isVisible()) win.show();
  };
  win.once("ready-to-show", () => {
    options.onReadyToShow?.();
    reveal();
  });
  if (!options.hidden) {
    timer = setTimeout(reveal, WINDOW_REVEAL_FALLBACK_MS);
    timer.unref?.();
  }
  win.once("closed", () => clearTimeout(timer));
}

type TrafficLightWindow = {
  isDestroyed(): boolean;
  isFullScreen(): boolean;
  setWindowButtonPosition?(position: { x: number; y: number }): void;
  on(event: "leave-full-screen", listener: () => void): unknown;
  webContents: {
    getZoomFactor?(): number;
    on(event: "zoom-changed", listener: () => void): unknown;
    on(event: "did-finish-load", listener: () => void): unknown;
  };
};

/** Centers macOS traffic lights vertically in the header bar at the page's current zoom. */
export function syncMacosTrafficLights(win: TrafficLightWindow) {
  if (win.isDestroyed() || win.isFullScreen()) return;
  win.setWindowButtonPosition?.(macosTrafficLightPosition(win.webContents.getZoomFactor?.() ?? 1));
}

/** Keeps macOS traffic lights vertically centered in the header bar when zoom changes. */
export function attachMacosTrafficLightSync(win: TrafficLightWindow) {
  if (typeof win.setWindowButtonPosition !== "function") return;
  const sync = () => syncMacosTrafficLights(win);
  win.webContents.on("zoom-changed", sync);
  // A zoom saved from last time applies as the page loads, with no zoom event.
  win.webContents.on("did-finish-load", sync);
  win.on("leave-full-screen", sync);
}

function windowChrome(platform: NodeJS.Platform) {
  const mac = platform === "darwin";
  return {
    show: true,
    autoHideMenuBar: true,
    frame: true,
    titleBarStyle: mac ? ("hiddenInset" as const) : undefined,
    trafficLightPosition: mac ? macosTrafficLightPosition(1) : undefined,
    ...(mac ? { disableAutoHideCursor: true } : {}),
  };
}

type WorkArea = { width: number; height: number };

// Smallest the app window can be dragged: the web shell's phone layout. 390 is the
// width the e2e suite runs that layout at (and the side panel's 384px max fits inside it);
// 480 keeps the header, composer and a few messages on screen.
export const APP_WINDOW_MIN_WIDTH = 390;
export const APP_WINDOW_MIN_HEIGHT = 480;

/** Opens as a window inside the screen's work area rather than filling it. */
export function browserWindowOptions(platform: NodeJS.Platform, workArea: WorkArea) {
  const minWidth = Math.min(APP_WINDOW_MIN_WIDTH, workArea.width);
  const minHeight = Math.min(APP_WINDOW_MIN_HEIGHT, workArea.height);
  return {
    width: Math.max(minWidth, Math.min(1280, Math.round(workArea.width * 0.8))),
    height: Math.max(minHeight, Math.min(840, Math.round(workArea.height * 0.85))),
    minWidth,
    minHeight,
    ...windowChrome(platform),
  };
}

/**
 * Unpackaged (dev) launches set the dock/taskbar icon by hand. macOS draws the file as-is,
 * so it needs the squircle-with-margins asset; packaged builds already use icon.icns.
 */
export function developmentIconFile(platform: NodeJS.Platform) {
  return platform === "darwin" ? "icon-macos.png" : "icon.png";
}

/** The first-run setup window is smaller and keeps the same platform chrome. Its page is always dark. */
export function setupWindowOptions(platform: NodeJS.Platform, workArea: WorkArea) {
  const width = Math.min(720, workArea.width);
  const height = Math.min(700, workArea.height);
  return {
    width,
    height,
    minWidth: Math.min(480, width),
    minHeight: Math.min(560, height),
    backgroundColor: DARK_BACKGROUND,
    ...windowChrome(platform),
  };
}

type Rectangle = { x: number; y: number; width: number; height: number };
/** The app window's last normal (unmaximized) rectangle and whether it was maximized or full screen. */
export type SavedWindowBounds = Rectangle & { maximized: boolean; fullScreen: boolean };

/** Reads what `JSON.stringify(SavedWindowBounds)` wrote; anything else means no saved bounds. */
export function parseSavedWindowBounds(text: string): SavedWindowBounds | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { x, y, width, height, maximized, fullScreen } = value as Record<string, unknown>;
  const integer = (n: unknown): n is number => Number.isSafeInteger(n);
  if (!integer(x) || !integer(y) || !integer(width) || !integer(height)) return null;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height, maximized: maximized === true, fullScreen: fullScreen === true };
}

function overlapArea(a: Rectangle, b: Rectangle) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/**
 * The saved bounds when at least half the window still lands on a connected display's work area
 * (displays do not overlap, so the shares add up); otherwise null, so the window opens at the default.
 */
export function restorableWindowBounds(
  saved: SavedWindowBounds | null,
  workAreas: Rectangle[],
): SavedWindowBounds | null {
  if (saved === null) return null;
  const visible = workAreas.reduce((sum, area) => sum + overlapArea(saved, area), 0);
  return visible * 2 >= saved.width * saved.height ? saved : null;
}
