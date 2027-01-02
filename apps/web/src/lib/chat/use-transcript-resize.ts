import type { RefObject } from "react";
import { useCallback, useEffectEvent, useLayoutEffect, useRef } from "react";

/** How long after a press something the reader opened can still be growing. */
const OPENING_MS = 500;

/**
 * Calls `onResize` when the chat changes size with no new message: a panel, the window or the
 * composer resized its box, or a picture, a chart or a card got its height late. What the reader
 * opens is left alone, so it stays where they pressed it.
 */
export function useTranscriptResize(
  scrollRef: RefObject<HTMLDivElement | null>,
  onResize: (boxResized: boolean) => void,
) {
  const contentRef = useRef<HTMLDivElement>(null);
  const pressedAt = useRef(Number.NEGATIVE_INFINITY);
  const settledSize = useRef("");
  const answer = useEffectEvent(onResize);

  useLayoutEffect(() => {
    const box = scrollRef.current;
    const content = contentRef.current;
    if (!box || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const boxResized = entries.some((entry) => entry.target === box);
      const opening = performance.now() - pressedAt.current < OPENING_MS || usesFrameIn(content);
      if (boxResized || !opening) answer(boxResized);
      settledSize.current = sizeOf(box);
    });
    // The border box, so a scrollbar appearing when the reader opens something is not a resize.
    observer.observe(box, { box: "border-box" });
    observer.observe(content);
    return () => observer.disconnect();
  }, [scrollRef]);

  const onClickCapture = useCallback(() => {
    pressedAt.current = performance.now();
  }, []);
  /** Whether the chat has changed size since it was last answered for. */
  const isResizing = useCallback((box: HTMLElement) => settledSize.current !== sizeOf(box), []);

  return { contentRef, onClickCapture, isResizing };
}

const sizeOf = (box: HTMLElement) => `${box.offsetWidth} ${box.offsetHeight} ${box.scrollHeight}`;

/** Presses inside a card's frame never reach the chat, but the frame holds the focus. */
function usesFrameIn(content: HTMLElement): boolean {
  const focused = document.activeElement;
  return focused?.tagName === "IFRAME" && content.contains(focused);
}
