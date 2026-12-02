import { useCallback, useEffect, useRef, useState } from "react";
import { readStoredString, writeStoredString } from "../../lib/preferences/stored-preference";

/**
 * The column of page thumbnails beside a paged file: how wide it is, whether it shows, and what
 * the reader chose last time.
 *
 * A deck opens with it when the viewer has room for it; a Word file or a PDF opens without it.
 * Its width and the reader's choice are kept in this browser, the way the side panel keeps its
 * width, and a viewer too narrow for it never opens with it.
 */

export type RailKind = "slide" | "page";

export const RAIL_MIN_WIDTH = 100;
/** The share of the viewer the column may take at most. */
export const RAIL_MAX_SHARE = 0.4;
export const RAIL_DEFAULT_WIDTH = 168;
/** Below this the viewer is too narrow to give a column to thumbnails by default. */
export const RAIL_WIDE_VIEWER = 640;

const WIDTH_KEY = "rakazo:office-thumbnails-width";
const shownKey = (kind: RailKind) => `rakazo:office-thumbnails-shown:${kind}`;

export function clampRailWidth(width: number, viewerWidth: number): number {
  const most = Math.max(RAIL_MIN_WIDTH, Math.floor(viewerWidth * RAIL_MAX_SHARE));
  return Math.round(Math.min(most, Math.max(RAIL_MIN_WIDTH, width)));
}

/** What the viewer opens with: the reader's last choice when there is room, else the default. */
export function railShown(kind: RailKind, viewerWidth: number, saved: boolean | null): boolean {
  if (viewerWidth < RAIL_WIDE_VIEWER) return false;
  return saved ?? kind === "slide";
}

export function readRailWidth(): number {
  const saved = Number(readStoredString(WIDTH_KEY));
  return saved >= RAIL_MIN_WIDTH ? saved : RAIL_DEFAULT_WIDTH;
}

export function readRailShown(kind: RailKind): boolean | null {
  const saved = readStoredString(shownKey(kind));
  return saved === "true" || saved === "false" ? saved === "true" : null;
}

/**
 * The rail's state for one viewer. `viewer` goes on the element the rail and the pages share,
 * whose width decides the default and the widest the rail may be.
 */
export function useThumbnailRail(kind: RailKind) {
  const viewer = useRef<HTMLDivElement>(null);
  const [viewerWidth, setViewerWidth] = useState(0);
  const [preferredWidth, setPreferredWidth] = useState(readRailWidth);
  // What the reader picked while this file is open; until then the saved choice decides.
  const [picked, setPicked] = useState<boolean | null>(null);

  useEffect(() => {
    const element = viewer.current;
    if (!element) return;
    setViewerWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setViewerWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const measured = viewerWidth > 0;
  const shown = measured && (picked ?? railShown(kind, viewerWidth, readRailShown(kind)));
  const width = clampRailWidth(preferredWidth, viewerWidth);

  const toggle = useCallback(() => {
    const next = !shown;
    setPicked(next);
    // A narrow viewer opens without the rail whatever was picked, so only a wide one remembers.
    if (viewerWidth >= RAIL_WIDE_VIEWER) writeStoredString(shownKey(kind), String(next));
  }, [shown, viewerWidth, kind]);

  const resize = useCallback(
    (next: number) => {
      const clamped = clampRailWidth(next, viewerWidth);
      setPreferredWidth(clamped);
      writeStoredString(WIDTH_KEY, String(clamped));
    },
    [viewerWidth],
  );

  const maxWidth = clampRailWidth(Number.POSITIVE_INFINITY, viewerWidth);
  return { viewer, shown, width, maxWidth, toggle, resize };
}
