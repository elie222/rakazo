import type { DragEvent, DragEventHandler } from "react";
import { useCallback, useEffect, useRef } from "react";
import { useEventListener } from "../../../lib/use-event-listener";

const EDGE_ZONE_PX = 56;
const MIN_VELOCITY_PX_PER_S = 120;
const MAX_VELOCITY_PX_PER_S = 720;
const MAX_FRAME_DELTA_MS = 50;

/** Signed px/s for scrolling while a drag sits near the top or bottom edge. */
export function dragEdgeScrollVelocity({
  pointerY,
  rectTop,
  rectBottom,
}: {
  pointerY: number;
  rectTop: number;
  rectBottom: number;
}): number {
  const height = rectBottom - rectTop;
  if (height <= 0) return 0;
  const zone = Math.min(EDGE_ZONE_PX, height / 4);
  if (zone <= 0) return 0;

  if (pointerY <= rectTop + zone) {
    const depth = Math.min(1, Math.max(0, (rectTop + zone - pointerY) / zone));
    return -velocityForDepth(depth);
  }
  if (pointerY >= rectBottom - zone) {
    const depth = Math.min(1, Math.max(0, (pointerY - (rectBottom - zone)) / zone));
    return velocityForDepth(depth);
  }
  return 0;
}

function velocityForDepth(depth: number): number {
  const eased = depth * depth;
  return MIN_VELOCITY_PX_PER_S + (MAX_VELOCITY_PX_PER_S - MIN_VELOCITY_PX_PER_S) * eased;
}

/**
 * Scrolls an overflowing container while a drag from one of its own rows sits near
 * its top or bottom edge, so off-screen drop targets can come into view.
 */
export function useDragEdgeScroll(): {
  onDragStart: DragEventHandler<HTMLElement>;
  onDragOver: DragEventHandler<HTMLElement>;
  onDragLeave: DragEventHandler<HTMLElement>;
  onDrop: DragEventHandler<HTMLElement>;
} {
  const containerRef = useRef<HTMLElement | null>(null);
  const activeRef = useRef(false);
  const pointerYRef = useRef(0);
  const frameRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number | null>(null);
  const remainderRef = useRef(0);

  const stopLoop = useCallback(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    lastFrameTimeRef.current = null;
    remainderRef.current = 0;
  }, []);

  const endDrag = useCallback(() => {
    activeRef.current = false;
    stopLoop();
  }, [stopLoop]);

  const tick = useCallback((now: number) => {
    frameRef.current = null;
    const container = containerRef.current;
    if (!container || !activeRef.current) {
      lastFrameTimeRef.current = null;
      remainderRef.current = 0;
      return;
    }

    const rect = container.getBoundingClientRect();
    const velocity = dragEdgeScrollVelocity({
      pointerY: pointerYRef.current,
      rectTop: rect.top,
      rectBottom: rect.bottom,
    });
    if (velocity === 0) {
      lastFrameTimeRef.current = null;
      remainderRef.current = 0;
      return;
    }

    const maxScroll = container.scrollHeight - container.clientHeight;
    if (maxScroll <= 0) {
      lastFrameTimeRef.current = null;
      remainderRef.current = 0;
      return;
    }
    if (velocity < 0 && container.scrollTop <= 0) {
      lastFrameTimeRef.current = null;
      remainderRef.current = 0;
      return;
    }
    if (velocity > 0 && container.scrollTop >= maxScroll) {
      lastFrameTimeRef.current = null;
      remainderRef.current = 0;
      return;
    }

    const previous = lastFrameTimeRef.current ?? now;
    const deltaMs = Math.min(MAX_FRAME_DELTA_MS, Math.max(0, now - previous));
    lastFrameTimeRef.current = now;
    const delta = (velocity * deltaMs) / 1000 + remainderRef.current;
    const whole = delta < 0 ? Math.ceil(delta) : Math.floor(delta);
    remainderRef.current = delta - whole;
    if (whole !== 0) {
      container.scrollTop = Math.min(maxScroll, Math.max(0, container.scrollTop + whole));
    }

    frameRef.current = requestAnimationFrame(tick);
  }, []);

  const ensureLoop = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(tick);
  }, [tick]);

  useEffect(() => endDrag, [endDrag]);
  useEventListener(window, "dragend", endDrag);
  useEventListener(window, "drop", endDrag);
  useEventListener(window, "blur", endDrag);

  const onDragStart = useCallback((event: DragEvent<HTMLElement>) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (!target.closest('[draggable="true"]')) return;
    containerRef.current = event.currentTarget;
    activeRef.current = true;
    pointerYRef.current = event.clientY;
  }, []);

  const onDragOver = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!activeRef.current) return;
      containerRef.current = event.currentTarget;
      pointerYRef.current = event.clientY;
      ensureLoop();
    },
    [ensureLoop],
  );

  const onDragLeave = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!activeRef.current) return;
      const related = event.relatedTarget;
      if (related instanceof Node && event.currentTarget.contains(related)) return;
      if (related === null) {
        const rect = event.currentTarget.getBoundingClientRect();
        const inside =
          event.clientX > rect.left &&
          event.clientX < rect.right &&
          event.clientY > rect.top &&
          event.clientY < rect.bottom;
        if (inside) return;
      }
      stopLoop();
    },
    [stopLoop],
  );

  const onDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (event.currentTarget === containerRef.current) endDrag();
    },
    [endDrag],
  );

  return { onDragStart, onDragOver, onDragLeave, onDrop };
}
