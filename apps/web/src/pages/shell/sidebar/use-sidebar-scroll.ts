import { useCallback, useRef, useState } from "react";

/** The filter and scroll position belong to the inbox across Space switches. */
export function useInboxNavigation() {
  const [filter, setFilter] = useState<string | null>(null);
  const scrollTop = useRef(0);
  const scrollRef = useCallback((list: HTMLDivElement | null) => {
    if (!list) return;
    list.scrollTop = scrollTop.current;
    return () => {
      scrollTop.current = list.scrollTop;
    };
  }, []);
  return { filter, setFilter, scrollRef };
}
