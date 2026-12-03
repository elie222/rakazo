import type { DesktopNotchEdge } from "@rakazo/contracts";

export type NotchView = "compact" | "alert" | "list";

/** The black shape: its width, the radius of its concave ears and of its bottom corners. */
export interface NotchShape {
  width: number;
  /** Fixed for the compact view; the open views are as tall as what they hold. */
  height: number | null;
  ears: number;
  bottom: number;
}

/** Each side of a physical notch the compact shape grows by, as the approved mockup draws it. */
const SIDE = 80;
const OPEN = { ears: 14, bottom: 24 };
const CLOSED = { ears: 6, bottom: 14 };

/** The shape of a view on an edge: as tall as the notch, or a 240 by 30 pill without one. */
export function notchShape(edge: DesktopNotchEdge, view: NotchView): NotchShape {
  if (view === "compact") {
    return edge.kind === "notch"
      ? { width: edge.notch.width + 2 * SIDE, height: edge.notch.height, ...CLOSED }
      : { width: 240, height: 30, ...CLOSED };
  }
  return { width: view === "alert" ? 400 : 460, height: null, ...OPEN };
}

/** Where an open view's content starts: below a physical notch, else a little off the edge. */
export const contentTop = (edge: DesktopNotchEdge) =>
  edge.kind === "notch" ? edge.notch.height + 8 : 12;
