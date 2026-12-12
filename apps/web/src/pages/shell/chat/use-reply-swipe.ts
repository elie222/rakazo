import { canSwipeToReply, createReplySwipe, REPLY_OFFSET } from "@rakazo/chat-ui/reply-swipe";
import type { ThreadMessage } from "@rakazo/contracts";
import type { TouchEvent } from "react";
import { useMemo } from "react";

function ownsTouch(target: EventTarget, frame: HTMLElement) {
  if (
    !(target instanceof Element) ||
    target.closest("button, a, input, textarea, select, [contenteditable]")
  )
    return true;
  for (let node: Element | null = target; node && node !== frame; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth && /auto|scroll/.test(getComputedStyle(node).overflowX))
      return true;
  }
  return false;
}

export function useReplySwipe(onReply: (message: ThreadMessage) => void) {
  function showDistance(frame: HTMLDivElement, distance: number) {
    frame.style.translate = distance ? `${distance}px` : "";
    frame.toggleAttribute("data-reply-ready", distance >= REPLY_OFFSET);
  }
  const swipe = useMemo(createReplySwipe, []);
  return (message: ThreadMessage) => {
    if (!canSwipeToReply(message)) return;
    return {
      onTouchStart(event: TouchEvent<HTMLDivElement>) {
        const touch = event.touches[0];
        if (
          !touch ||
          ownsTouch(event.target, event.currentTarget) ||
          window.getSelection()?.isCollapsed === false
        ) {
          swipe.cancel();
          return;
        }
        swipe.start(touch, event.touches.length);
      },
      onTouchMove(event: TouchEvent<HTMLDivElement>) {
        const touch = event.touches[0];
        if (!touch || event.touches.length !== 1) swipe.cancel();
        const distance = touch ? swipe.move(touch) : 0;
        showDistance(event.currentTarget, distance);
      },
      onTouchCancel(event: TouchEvent<HTMLDivElement>) {
        swipe.cancel();
        showDistance(event.currentTarget, 0);
      },
      onTouchEnd(event: TouchEvent<HTMLDivElement>) {
        showDistance(event.currentTarget, 0);
        const touch = event.changedTouches[0];
        if (
          touch &&
          swipe.end(touch) &&
          event.touches.length === 0 &&
          window.getSelection()?.isCollapsed !== false
        )
          onReply(message);
      },
    };
  };
}
