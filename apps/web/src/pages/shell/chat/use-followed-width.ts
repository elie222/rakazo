import type { RefObject } from "react";
import { useEffect, useRef } from "react";

/**
 * Keeps a followed transcript at its end when its width changes: a narrower chat wraps its text
 * taller, which leaves the end below the view. Returns the width last followed.
 */
export function useFollowedWidth(
  scrollRef: RefObject<HTMLDivElement | null>,
  following: RefObject<boolean>,
  snapToEnd: () => void,
) {
  const followedWidth = useRef(0);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    followedWidth.current = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === followedWidth.current) return;
      followedWidth.current = element.clientWidth;
      if (following.current) snapToEnd();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [scrollRef, following, snapToEnd]);
  return followedWidth;
}
