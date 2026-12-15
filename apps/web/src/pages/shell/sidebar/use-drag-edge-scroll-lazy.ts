import { bestEffort } from "@rakazo/logging/best-effort";
import type { DragEventHandler } from "react";
import { useCallback, useEffect, useRef } from "react";
import { importChunk } from "../../../lib/platform/preload-recovery";
import type { DragEdgeScroll } from "./drag-edge-scroll";

/**
 * Loads edge-scroll after paint so it stays out of the web startup set. Drag handlers
 * no-op until the chunk arrives; a normal sidebar paint finishes that before a drag starts.
 */
export function useDragEdgeScroll(): {
  onDragStart: DragEventHandler<HTMLElement>;
  onDragOver: DragEventHandler<HTMLElement>;
  onDragLeave: DragEventHandler<HTMLElement>;
  onDrop: DragEventHandler<HTMLElement>;
} {
  const apiRef = useRef<DragEdgeScroll | null>(null);

  useEffect(() => {
    let cancelled = false;
    void bestEffort(
      "load sidebar edge scroll",
      importChunk(() => import("./drag-edge-scroll")),
    ).then((module) => {
      if (cancelled || !module) return;
      apiRef.current = module.createDragEdgeScroll();
    });
    return () => {
      cancelled = true;
      apiRef.current?.dispose();
      apiRef.current = null;
    };
  }, []);

  const onDragStart = useCallback<DragEventHandler<HTMLElement>>((event) => {
    apiRef.current?.onDragStart(event);
  }, []);
  const onDragOver = useCallback<DragEventHandler<HTMLElement>>((event) => {
    apiRef.current?.onDragOver(event);
  }, []);
  const onDragLeave = useCallback<DragEventHandler<HTMLElement>>((event) => {
    apiRef.current?.onDragLeave(event);
  }, []);
  const onDrop = useCallback<DragEventHandler<HTMLElement>>((event) => {
    apiRef.current?.onDrop(event);
  }, []);

  return { onDragStart, onDragOver, onDragLeave, onDrop };
}
