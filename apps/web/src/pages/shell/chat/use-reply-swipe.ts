import { canSwipeToReply, createReplySwipe, REPLY_OFFSET } from "@rakazo/chat-ui/reply-swipe";
import type { ThreadMessage } from "@rakazo/contracts";
import { isPendingSendMessage } from "@rakazo/core";
import type { RefObject, TouchEvent } from "react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useEventListener } from "../../../lib/use-event-listener";

type SwipeHandlers = {
  onTouchStart: (event: TouchEvent<HTMLDivElement>) => void;
  onTouchMove: (event: TouchEvent<HTMLDivElement>) => void;
  onTouchCancel: () => void;
  onTouchEnd: (event: TouchEvent<HTMLDivElement>) => void;
};

const SUPPORTS_TOUCH =
  typeof window !== "undefined" &&
  ("ontouchstart" in window || navigator.maxTouchPoints > 0 || typeof TouchEvent !== "undefined");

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
  onReply?: (message: ThreadMessage) => void,
) {
  const onReplyRef = useRef(onReply);
  onReplyRef.current = onReply;
  const active = useRef<{
    frame: HTMLDivElement;
    travel: number;
    observer: MutationObserver;
  } | null>(null);
  const handlerCache = useRef(new WeakMap<ThreadMessage, SwipeHandlers>());
  useEffect(() => () => active.current?.observer.disconnect(), []);
  const swipe = useMemo(createReplySwipe, []);
  const showDistance = useCallback((frame: HTMLDivElement, distance: number) => {
    if (active.current?.frame !== frame) return;
    frame.style.translate = distance
      ? `${(distance * active.current.travel) / REPLY_OFFSET}px`
      : "";
    frame.toggleAttribute("data-reply-ready", distance >= REPLY_OFFSET);
  }, []);
  const reset = useCallback(() => {
    active.current?.observer.disconnect();
    swipe.cancel();
    if (active.current) showDistance(active.current.frame, 0);
    active.current = null;
  }, [swipe, showDistance]);
  // Clear a removed row or a second contact outside the bubble before starting a new swipe.
  useEventListener(document, "touchstart", reset, true);
  const onTouchMove = useCallback(
    (event: TouchEvent<HTMLDivElement>) => {
      const touch = event.touches[0];
      if (!touch || event.touches.length !== 1) swipe.cancel();
      const distance = touch ? swipe.move(touch) : 0;
      showDistance(event.currentTarget, distance);
    },
    [swipe, showDistance],
  );
  const hasReply = Boolean(onReply);
  return useCallback(
    (message: ThreadMessage): SwipeHandlers | undefined => {
      if (
        !SUPPORTS_TOUCH ||
        !hasReply ||
        isPendingSendMessage(message) ||
        !canSwipeToReply(message)
      )
        return undefined;
      const cached = handlerCache.current.get(message);
      if (cached) return cached;
      const handlers: SwipeHandlers = {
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
        onTouchMove,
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
            onReplyRef.current?.(message);
          }
        },
      };
      handlerCache.current.set(message, handlers);
      return handlers;
    },
    [hasReply, onTouchMove, reset, scrollRef, swipe],
  );
}
