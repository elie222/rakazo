import { randomUUID } from "node:crypto";
import { deadlineSignal, pointSourceBlocks, withAbort } from "@rakazo/core";
import type { DesktopCapturerSource } from "electron";
import type { CoveredWindow, PointBackend } from "./point-backend.js";
import type { Point, PointDisplay, Rect } from "./point-geometry.js";
import { clipTo, deviceSize, MAX_SCREEN_PIXELS } from "./point-geometry.js";
import type { Refusal } from "./point-target.js";
import { acceptHit, isPrivateSurface } from "./point-target.js";

export const MIN_REGION = 12;
const MAX_CROP_EDGE = 1600;

function regionProbePoints(rect: Rect): Point[] {
  const points: Point[] = [];
  for (const fx of [0.1, 0.5, 0.9])
    for (const fy of [0.1, 0.5, 0.9])
      points.push({ x: rect.x + rect.width * fx, y: rect.y + rect.height * fy });
  return points;
}

export function regionVerdict(
  windows: readonly CoveredWindow[] | null,
): { ok: true; app: string | null } | { ok: false; reason: Refusal } {
  if (windows === null) return { ok: false, reason: "unsupported" };
  if (windows.some(isPrivateSurface)) return { ok: false, reason: "private" };
  if (windows.some((window) => window.protected)) return { ok: false, reason: "protected" };
  if (!windows.length) return { ok: false, reason: "uncertain" };
  const apps = new Set(windows.map((window) => window.app || window.appId).filter(Boolean));
  return { ok: true, app: apps.size === 1 ? [...apps][0]! : null };
}

export function cropRect(
  display: PointDisplay,
  rect: Rect,
  captured: { width: number; height: number },
): Rect {
  const sx = captured.width / display.bounds.width;
  const sy = captured.height / display.bounds.height;
  const x = Math.max(0, Math.floor((rect.x - display.bounds.x) * sx));
  const y = Math.max(0, Math.floor((rect.y - display.bounds.y) * sy));
  return {
    x,
    y,
    width: Math.max(1, Math.min(captured.width - x, Math.ceil(rect.width * sx))),
    height: Math.max(1, Math.min(captured.height - y, Math.ceil(rect.height * sy))),
  };
}

export type ShotSize = { width: number; height: number };
export type Shot = Pick<DesktopCapturerSource, "display_id" | "thumbnail">;

type RegionResult =
  | { ok: true; app: string | null; crop: string; mixed: boolean }
  | { ok: false; reason: Refusal | "screen" };

export async function capturePointRegion(deps: {
  backend: PointBackend;
  display: PointDisplay;
  rect: Rect;
  signal: AbortSignal;
  ownPids: ReadonlySet<number>;
  hidden: <T>(capture: () => Promise<T>) => Promise<T>;
  windowKey?: string;
  own: () => readonly Rect[];
  capture: (size: ShotSize) => Promise<Shot[]>;
  screenAccess: () => string;
}): Promise<RegionResult> {
  const { backend, display, rect, ownPids } = deps;
  const signal = deadlineSignal(5000, deps.signal);
  const refused = { ok: false, reason: "uncertain" } as const;
  try {
    if (deps.screenAccess() !== "granted") return { ok: false, reason: "screen" };
    const windows = await backend.windowsIn(rect, signal);
    const verdict = regionVerdict(windows);
    if (!verdict.ok) return verdict;
    for (const point of regionProbePoints(rect)) {
      signal.throwIfAborted();
      const hit = await backend.hit(point, signal);
      const probe = acceptHit(hit, { ownPids, newKey: randomUUID, point });
      if (probe.kind === "refused" && probe.reason === "denied" && !deps.windowKey) break;
      if (probe.kind === "refused") return { ok: false, reason: probe.reason };
      if (probe.kind === "none") return refused;
      if (deps.windowKey && probe.target.windowKey !== deps.windowKey) return refused;
    }
    const app = verdict.app
      ? pointSourceBlocks([{ role: "region", label: verdict.app, app: verdict.app }])[0]!.app
      : null;
    const size = deviceSize(display);
    if (size.width * size.height > MAX_SCREEN_PIXELS || display.id === -1 || display.id === -10)
      return refused;
    signal.throwIfAborted();
    let mixed = false;
    const sources = await deps.hidden(() => {
      signal.throwIfAborted();
      mixed = deps.own().some((frame) => clipTo(frame, rect) !== null);
      return withAbort(deps.capture(size), signal);
    });
    const [source, extra] = sources.filter((item) => item.display_id === String(display.id));
    if (!source || extra || source.thumbnail.isEmpty()) return refused;
    const after = await backend.windowsIn(rect, signal);
    if (!after || JSON.stringify(after) !== JSON.stringify(windows) || signal.aborted)
      return refused;
    const captured = source.thumbnail.getSize();
    if (Math.abs((captured.width * size.height) / size.width - captured.height) > 2) return refused;
    if (captured.width * captured.height > MAX_SCREEN_PIXELS) return refused;
    let crop = source.thumbnail.crop(cropRect(display, rect, captured));
    const { width, height } = crop.getSize();
    if (!width || !height || crop.isEmpty()) return refused;
    if (Math.max(width, height) > MAX_CROP_EDGE)
      crop = crop.resize(width > height ? { width: MAX_CROP_EDGE } : { height: MAX_CROP_EDGE });
    return { ok: true, app: mixed ? null : app, crop: crop.toDataURL(), mixed };
  } catch {
    return refused;
  }
}
