import type { ThreadMessage } from "@rakazo/contracts";

/** Minimum indexed turns before showing the right-edge conversation minimap. */
const MIN_MINIMAP_ITEMS = 3;
/** Narrow columns (phones or side-panel splits) hide the minimap to avoid crowding bubbles. */
const MIN_MINIMAP_WIDTH = 720;
/** Short transcripts that fit on screen without scrolling stay uncluttered. */
const MIN_MINIMAP_OVERFLOW = 80;
/** Viewport offset (px below transcript top, clearing the floating header) for active-turn tracking. */
const MINIMAP_ANCHOR_OFFSET = 130;

const MAX_LABEL_LENGTH = 160;
const MAX_SOURCE_SCAN = 320;

type MinimapItem = {
  id: string;
  label: string;
};

function compactLabel(raw: string): string {
  const collapsed = raw.slice(0, MAX_SOURCE_SCAN).replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed.length > MAX_LABEL_LENGTH
    ? `${collapsed.slice(0, MAX_LABEL_LENGTH - 1).trimEnd()}…`
    : collapsed;
}

/**
 * Extracts chronological prompt turns for the transcript minimap. Prefers user turns so each tick
 * marks a prompt; falls back to all visible turns when a thread has only bot messages.
 */
export function buildMinimapItems(
  messages: readonly ThreadMessage[],
  preview: (message: ThreadMessage) => string,
): MinimapItem[] {
  const userItems: MinimapItem[] = [];
  const allItems: MinimapItem[] = [];
  for (const message of messages) {
    const label = compactLabel(preview(message));
    if (!label) continue;
    const item = { id: message.id, label };
    allItems.push(item);
    if (message.role === "user") userItems.push(item);
  }
  const selected = userItems.length > 0 ? userItems : allItems;
  return selected.length >= MIN_MINIMAP_ITEMS ? selected : [];
}

/** True when the transcript is wide enough for a side rail and tall enough to scroll. */
export function minimapFitsViewport(
  element: Pick<HTMLElement, "clientWidth" | "clientHeight" | "scrollHeight">,
): boolean {
  return (
    element.clientWidth >= MIN_MINIMAP_WIDTH &&
    element.scrollHeight > element.clientHeight + MIN_MINIMAP_OVERFLOW
  );
}

/**
 * Picks the turn currently anchored near the top of the transcript viewport using O(log n)
 * binary search over mounted rows in chronological order (or the last turn at the bottom).
 */
export function activeMinimapItemId<T extends { id: string }>(
  scroller: Pick<
    HTMLElement,
    "scrollTop" | "scrollHeight" | "clientHeight" | "getBoundingClientRect"
  >,
  mounted: readonly T[],
  measureTop: (entry: T) => number,
  fallbackId: string | null = null,
): string | null {
  if (mounted.length === 0) return fallbackId;
  if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 4) {
    return fallbackId ?? mounted.at(-1)!.id;
  }
  const threshold = scroller.getBoundingClientRect().top + MINIMAP_ANCHOR_OFFSET;
  let lo = 0;
  let hi = mounted.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (measureTop(mounted[mid]!) <= threshold) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return mounted[Math.max(best, 0)]!.id;
}

/** Maps a scroll position from a source list onto a proportionally sized target list. */
export function syncProportionalScrollTop(
  source: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">,
  target: Pick<HTMLElement, "scrollHeight" | "clientHeight">,
): number | null {
  const sourceMax = source.scrollHeight - source.clientHeight;
  const targetMax = target.scrollHeight - target.clientHeight;
  if (sourceMax <= 0 || targetMax <= 0) return null;
  const ratio = Math.min(1, Math.max(0, source.scrollTop / sourceMax));
  return ratio * targetMax;
}
