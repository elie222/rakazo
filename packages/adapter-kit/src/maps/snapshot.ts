import type { PageMapView } from "@rakazo/contracts";

/** Draws one still map picture. Off until an operator configures a source. */
export interface MapSnapshotProvider {
  /**
   * An SVG of the view in Web Mercator, where the world is `256 * 2 ** zoom` CSS pixels wide (a
   * page places its pins with that scale), and the credit shown beside it.
   */
  snapshot(view: PageMapView, signal: AbortSignal): Promise<{ svg: string; attribution: string }>;
}
