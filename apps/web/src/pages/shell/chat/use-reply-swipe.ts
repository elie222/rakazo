import { canSwipeToReply, createReplySwipe, REPLY_OFFSET } from "@rakazo/chat-ui/reply-swipe";
import type { ThreadMessage } from "@rakazo/contracts";
import { isPendingSendMessage } from "@rakazo/core";
import type { RefObject, TouchEvent } from "react";
import { useEffect, useMemo, useRef } from "react";
import { useEventListener } from "../../../lib/use-event-listener";

function ownsTouch(target: EventTarget, frame: HTMLElement) {
  if (
    !(target instanceof Element) ||
    !frame.contains(target) ||
    target.closest(
      "button:not([data-message-attachment]), a, audio, video, input, textarea, select, [contenteditable]",
    )
  )
    return true;
  for (let node: Element | null = target; node && node !== frame; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth && /auto|scroll/.test(getComputedStyle(node).overflowX))
      return true;
  }
  return false;
}

export function useReplySwipe(
  scrollRef: RefObject<HTMLDivElement | null>,
  onReply: (message: ThreadMessage) => void,
) {
  const active = useRef<{
    frame: HTMLDivElement;
    travel: number;
    observer: MutationObserver;
  } | null>(null);
  useEffect(() => () => active.current?.observer.disconnect(), []);
  function showDistance(frame: HTMLDivElement, distance: number) {
    if (active.current?.frame !== frame) return;
    frame.style.translate = distance
      ? `${(distance * active.current.travel) / REPLY_OFFSET}px`
      : "";
    frame.toggleAttribute("data-reply-ready", distance >= REPLY_OFFSET);
  }
  const swipe = useMemo(createReplySwipe, []);
  function reset() {
    active.current?.observer.disconnect();
    swipe.cancel();
    if (active.current) showDistance(active.current.frame, 0);
    active.current = null;
  }
  // Clear a removed row or a second contact outside the bubble before starting a new swipe.
  useEventListener(document, "touchstart", reset, true);
  return (message: ThreadMessage) => {
    if (isPendingSendMessage(message) || !canSwipeToReply(message)) return;
    return {
      onTouchStart(event: TouchEvent<HTMLDivElement>) {
        const touch = event.touches[0];
        if (
          event.touches.length !== 1 ||
          !touch ||
          ownsTouch(event.target, event.currentTarget) ||
          window.getSelection()?.isCollapsed === false
        ) {
          reset();
          return;
        }
        const frame = event.currentTarget;
        const edge = scrollRef.current?.getBoundingClientRect().right ?? window.innerWidth;
        // A loaded photo can replace the touched filename. Its touchend then misses the frame.
        const target = event.target;
        const observer = new MutationObserver(() => {
          if (target instanceof Node && !frame.contains(target)) reset();
        });
        observer.observe(frame, { childList: true, subtree: true });
        active.current = {
          observer,
          frame,
          travel: Math.max(0, Math.min(REPLY_OFFSET, edge - frame.getBoundingClientRect().right)),
        };
        swipe.start(touch, event.touches.length, window.innerWidth);
      },
      onTouchMove(event: TouchEvent<HTMLDivElement>) {
        const touch = event.touches[0];
        if (!touch || event.touches.length !== 1) swipe.cancel();
        const distance = touch ? swipe.move(touch) : 0;
        showDistance(event.currentTarget, distance);
      },
      onTouchCancel: reset,
      onTouchEnd(event: TouchEvent<HTMLDivElement>) {
        if (active.current?.frame !== event.currentTarget) return;
        const touch = event.changedTouches[0];
        const reply =
          touch &&
          swipe.end(touch) &&
          event.touches.length === 0 &&
          window.getSelection()?.isCollapsed !== false;
        reset();
        if (reply) {
          event.preventDefault();
          onReply(message);
        }
      },
    };
  };
}
