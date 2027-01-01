import { pointAskFrameInset } from "@rakazo/contracts";

export type Point = { x: number; y: number };
export type Rect = { x: number; y: number; width: number; height: number };
export type PointDisplay = { id: number; bounds: Rect; workArea: Rect; scaleFactor: number };

export const MAX_SCREEN_PIXELS = 40_000_000;

export function deviceSize(display: PointDisplay) {
  return {
    width: Math.round(display.bounds.width * display.scaleFactor),
    height: Math.round(display.bounds.height * display.scaleFactor),
  };
}

export function contains(rect: Rect, point: Point): boolean {
  return (
    point.x >= rect.x &&
    point.y >= rect.y &&
    point.x < rect.x + rect.width &&
    point.y < rect.y + rect.height
  );
}

export function displayAt(displays: readonly PointDisplay[], point: Point): PointDisplay | null {
  return displays.find((display) => contains(display.bounds, point)) ?? null;
}

function inset(frame: number, box: number) {
  const spare = frame - box;
  return spare >= 0 ? spare : spare / 2;
}

export function surfaceOrigin(frame: Rect, box: Rect | null): Point {
  if (!box || box.width <= 0 || box.height <= 0) return { x: frame.x, y: frame.y };
  return {
    x: frame.x - box.x + inset(frame.width, box.width),
    y: frame.y - box.y + inset(frame.height, box.height),
  };
}

export function overlayToGlobal(display: PointDisplay, local: Point): Point | null {
  if (!Number.isFinite(local.x) || !Number.isFinite(local.y)) return null;
  const point = { x: display.bounds.x + local.x, y: display.bounds.y + local.y };
  return contains(display.bounds, point) ? point : null;
}

export function globalToOverlay(display: PointDisplay, rect: Rect): Rect {
  return { ...rect, x: rect.x - display.bounds.x, y: rect.y - display.bounds.y };
}

export function clipTo(rect: Rect, bounds: Rect): Rect | null {
  const x = Math.max(rect.x, bounds.x);
  const y = Math.max(rect.y, bounds.y);
  const right = Math.min(rect.x + rect.width, bounds.x + bounds.width);
  const bottom = Math.min(rect.y + rect.height, bounds.y + bounds.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

export function union(rects: readonly Rect[]): Rect | null {
  if (!rects.length) return null;
  const x = Math.min(...rects.map((rect) => rect.x));
  const y = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  return { x, y, width: right - x, height: bottom - y };
}

const GAP = 11;
const TOP_GAP = 12;
const EDGE = 12;

export function inside(workArea: Rect): Rect {
  return {
    x: workArea.x + EDGE,
    y: workArea.y + EDGE,
    width: Math.max(0, workArea.width - EDGE * 2),
    height: Math.max(0, workArea.height - EDGE * 2),
  };
}

export function displayLayout(displays: readonly PointDisplay[]): string {
  return JSON.stringify(
    displays
      .map(({ id, bounds, scaleFactor }) => [
        id,
        bounds.x,
        bounds.y,
        bounds.width,
        bounds.height,
        scaleFactor,
      ])
      .sort((a, b) => a[0]! - b[0]!),
  );
}

export function placeTopCentre(size: { width: number; height: number }, workArea: Rect): Point {
  return {
    x: Math.round(workArea.x + Math.max(0, workArea.width - size.width) / 2),
    y: workArea.y + TOP_GAP,
  };
}

export const PLACED_SLACK = 2;

export function sameFrame(actual: Rect, expected: Rect, slack: number): boolean {
  return (
    Math.abs(actual.x - expected.x) <= slack &&
    Math.abs(actual.y - expected.y) <= slack &&
    Math.abs(actual.width - expected.width) <= slack &&
    Math.abs(actual.height - expected.height) <= slack
  );
}

export function overlayInPlace(actual: Rect, expected: Rect, placed: boolean | null): boolean {
  if (placed === null) return sameFrame(actual, expected, PLACED_SLACK);
  return placed && sameFrame({ ...actual, x: expected.x, y: expected.y }, expected, PLACED_SLACK);
}

export function placeBeneath(
  anchor: Rect,
  size: { width: number; height: number },
  workArea: Rect,
): Point {
  const area = inside(workArea);
  const below = anchor.y + anchor.height + GAP;
  const above = anchor.y - GAP - size.height;
  const y =
    below + size.height <= area.y + area.height
      ? below
      : above >= area.y
        ? above
        : anchor.y + anchor.height - GAP - size.height;
  return {
    x: Math.round(clampAxis(anchor.x, size.width, area.x, area.width)),
    y: Math.round(clampAxis(y, size.height, area.y, area.height)),
  };
}

function clampAxis(start: number, length: number, min: number, available: number): number {
  if (length >= available) return min;
  return Math.min(Math.max(start, min), min + available - length);
}

export const COMPOSER_SIZE = { width: 315, height: 48 };
export const PROMPT_BAR_SIZE = { width: 560, height: 48 };
const COMPOSER_MAX_HEIGHT = 400;
export const PANEL_SIZE = { width: 625, height: 392 };
export const FRAME_INSET = pointAskFrameInset(process.platform);

export function frameOf(card: Rect, inset = FRAME_INSET): Rect {
  return {
    x: card.x - inset,
    y: card.y - inset,
    width: card.width + inset * 2,
    height: card.height + inset * 2,
  };
}

export function cardOf(frame: Rect, inset = FRAME_INSET): Rect {
  return frameOf(frame, -inset);
}

export function cardNow(
  frame: Rect,
  placed: Rect | null,
  wayland: boolean,
  inset = FRAME_INSET,
): Rect {
  return wayland && placed ? placed : cardOf(frame, inset);
}

export function composerBounds(
  current: Rect,
  height: number,
  opensAbove: boolean,
  area: Rect,
): Rect {
  const next = Math.round(Math.min(COMPOSER_MAX_HEIGHT, Math.max(COMPOSER_SIZE.height, height)));
  const width = Math.min(
    area.width,
    Math.max(current.width, next > COMPOSER_SIZE.height ? COMPOSER_SIZE.width + 45 : 0),
  );
  return {
    x: Math.max(area.x, Math.min(current.x, area.x + area.width - width)),
    y: Math.max(
      area.y,
      Math.min(
        area.y + area.height - next,
        opensAbove ? current.y + current.height - next : current.y,
      ),
    ),
    width,
    height: next,
  };
}
