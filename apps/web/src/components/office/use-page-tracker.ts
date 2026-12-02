import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Which page of a scrolled list of pages is in view, and a way to scroll to one.
 *
 * The page shown is the one with the most of itself on screen, so a tall page that fills the
 * view counts even when its top has scrolled away. A page gone to stays the page shown while it
 * is on screen, until the reader scrolls on their own: the last page, scrolled to as far as it
 * goes, may show less of itself than the one above.
 */
export function usePageTracker(pageCount: number) {
  const scroller = useRef<HTMLElement>(null);
  const pages = useRef<(HTMLElement | null)[]>([]);
  const [page, setPage] = useState(1);
  // The page last gone to, shown until the reader scrolls on their own.
  const wanted = useRef(-1);

  useEffect(() => {
    const root = scroller.current;
    if (!root || pageCount === 0) return;
    const shown = new Map<number, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const index = pages.current.indexOf(entry.target as HTMLElement);
          shown.set(index, entry.isIntersecting ? entry.intersectionRect.height : 0);
        }
        let best = 0;
        let bestHeight = -1;
        for (const [index, height] of shown) {
          if (height > bestHeight) {
            best = index;
            bestHeight = height;
          }
        }
        if (wanted.current >= 0 && (shown.get(wanted.current) ?? 0) > 0) best = wanted.current;
        setPage(best + 1);
      },
      { root, threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] },
    );
    for (const element of pages.current.slice(0, pageCount)) if (element) observer.observe(element);
    return () => observer.disconnect();
  }, [pageCount]);

  const goTo = useCallback((next: number) => {
    wanted.current = next - 1;
    pages.current[next - 1]?.scrollIntoView({ block: "start" });
    setPage(next);
  }, []);

  const register = useCallback(
    (index: number) => (element: HTMLElement | null) => {
      pages.current[index] = element;
    },
    [],
  );

  /** The reader scrolled on their own, so the page in view decides again. */
  const release = useCallback(() => {
    wanted.current = -1;
  }, []);

  return { scroller, register, page, goTo, release };
}
