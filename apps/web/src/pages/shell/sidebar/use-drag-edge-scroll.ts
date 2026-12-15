import { useEffect, useRef } from "react";
import type { DragEdgeScroll } from "./drag-edge-scroll";
import { createDragEdgeScroll } from "./drag-edge-scroll";

export {
  createDragEdgeScroll,
  type DragEdgeScroll,
  dragEdgeScrollVelocity,
} from "./drag-edge-scroll";

/** Sync hook for unit tests; the sidebar loads {@link createDragEdgeScroll} lazily after paint. */
export function useDragEdgeScroll(): Omit<DragEdgeScroll, "dispose"> {
  const apiRef = useRef<DragEdgeScroll | null>(null);
  if (!apiRef.current) apiRef.current = createDragEdgeScroll();
  useEffect(() => () => apiRef.current?.dispose(), []);
  return apiRef.current;
}
