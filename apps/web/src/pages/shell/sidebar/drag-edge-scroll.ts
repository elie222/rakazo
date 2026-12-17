import type { DragEventHandler } from "react";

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

export type DragEdgeScroll = {
  onDragStart: DragEventHandler<HTMLElement>;
  onDragOver: DragEventHandler<HTMLElement>;
  onDragLeave: DragEventHandler<HTMLElement>;
  onDrop: DragEventHandler<HTMLElement>;
  dispose: () => void;
};

/**
 * Scrolls an overflowing container while a drag from one of its own rows sits near
 * its top or bottom edge, so off-screen drop targets can come into view.
 */
export function createDragEdgeScroll(): DragEdgeScroll {
  let container: HTMLElement | null = null;
  let active = false;
  let pointerY = 0;
  let frame: number | null = null;
  let lastFrameTime: number | null = null;
  let remainder = 0;

  const stopLoop = () => {
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    lastFrameTime = null;
    remainder = 0;
  };

  const endDrag = () => {
    active = false;
    stopLoop();
  };

  const tick = (now: number) => {
    frame = null;
    if (!container || !active) {
      lastFrameTime = null;
      remainder = 0;
      return;
    }

    const rect = container.getBoundingClientRect();
    const velocity = dragEdgeScrollVelocity({
      pointerY,
      rectTop: rect.top,
      rectBottom: rect.bottom,
    });
    if (velocity === 0) {
      lastFrameTime = null;
      remainder = 0;
      return;
    }

    const maxScroll = container.scrollHeight - container.clientHeight;
    if (maxScroll <= 0) {
      lastFrameTime = null;
      remainder = 0;
      return;
    }
    if (velocity < 0 && container.scrollTop <= 0) {
      lastFrameTime = null;
      remainder = 0;
      return;
    }
    if (velocity > 0 && container.scrollTop >= maxScroll) {
      lastFrameTime = null;
      remainder = 0;
      return;
    }

    const previous = lastFrameTime ?? now;
    const deltaMs = Math.min(MAX_FRAME_DELTA_MS, Math.max(0, now - previous));
    lastFrameTime = now;
    const delta = (velocity * deltaMs) / 1000 + remainder;
    const whole = delta < 0 ? Math.ceil(delta) : Math.floor(delta);
    remainder = delta - whole;
    if (whole !== 0) {
      container.scrollTop = Math.min(maxScroll, Math.max(0, container.scrollTop + whole));
    }

    frame = requestAnimationFrame(tick);
  };

  const ensureLoop = () => {
    if (frame !== null) return;
    frame = requestAnimationFrame(tick);
  };

  window.addEventListener("dragend", endDrag);
  window.addEventListener("drop", endDrag);
  window.addEventListener("blur", endDrag);

  const onDragStart: DragEventHandler<HTMLElement> = (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (!target.closest('[draggable="true"]')) return;
    container = event.currentTarget;
    active = true;
    pointerY = event.clientY;
  };

  const onDragOver: DragEventHandler<HTMLElement> = (event) => {
    if (!active) return;
    container = event.currentTarget;
    pointerY = event.clientY;
    ensureLoop();
  };

  const onDragLeave: DragEventHandler<HTMLElement> = (event) => {
    if (!active) return;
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
  };

  const onDrop: DragEventHandler<HTMLElement> = (event) => {
    if (event.currentTarget === container) endDrag();
  };

  return {
    onDragStart,
    onDragOver,
    onDragLeave,
    onDrop,
    dispose() {
      endDrag();
      window.removeEventListener("dragend", endDrag);
      window.removeEventListener("drop", endDrag);
      window.removeEventListener("blur", endDrag);
    },
  };
}
