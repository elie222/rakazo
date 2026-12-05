/**
 * What this browser tab remembers about an open computer. Android can throw away a page in the
 * background and load it again on return, so an open computer and its zoom have to outlive it.
 * The zoom is kept for each computer, so one opened again later starts as the person left it.
 */

const OPEN_KEY = "rakazo.computerOpen";
const VIEW_KEY = "rakazo.computerView.";

export type ScreenViewMemory = {
  scale: number;
  centerX: number;
  centerY: number;
  free: boolean;
};

function read(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    // Private windows can refuse storage. The computer then simply starts closed and at fit.
  }
}

export function rememberOpenComputer(botId: string) {
  write(OPEN_KEY, botId);
}

export function recallOpenComputer() {
  return read(OPEN_KEY);
}

export function forgetOpenComputer() {
  write(OPEN_KEY, null);
}

function asScreenView(value: unknown): ScreenViewMemory | null {
  if (!value || typeof value !== "object") return null;
  const { scale, centerX, centerY, free } = value as Record<string, unknown>;
  if (
    typeof scale !== "number" ||
    typeof centerX !== "number" ||
    typeof centerY !== "number" ||
    typeof free !== "boolean" ||
    !Number.isFinite(scale) ||
    !Number.isFinite(centerX) ||
    !Number.isFinite(centerY) ||
    scale < 0
  ) {
    return null;
  }
  return { scale, centerX, centerY, free };
}

/** The zoom and position a framed screen reported, or null for any other message. */
export function screenViewMessage(data: unknown): ScreenViewMemory | null {
  if (!data || typeof data !== "object") return null;
  return asScreenView((data as Record<string, unknown>).rakazoScreenView);
}

export function rememberScreenView(botId: string | undefined, view: ScreenViewMemory) {
  if (botId) write(`${VIEW_KEY}${botId}`, JSON.stringify(view));
}

export function recallScreenView(botId: string | undefined): ScreenViewMemory | null {
  if (!botId) return null;
  const saved = read(`${VIEW_KEY}${botId}`);
  if (!saved) return null;
  try {
    return asScreenView(JSON.parse(saved));
  } catch {
    return null;
  }
}

export function forgetScreenView(botId: string | undefined) {
  if (botId) write(`${VIEW_KEY}${botId}`, null);
}
