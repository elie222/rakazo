import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { RefObject } from "react";
import { createContext, useMemo, useRef, useState } from "react";
import type { ViewInstance } from "react-native";

type MeasurableView = Pick<ViewInstance, "measureInWindow">;
const VIEWPORT_QUIET_MS = 80;

export const ThreadMediaViewportContext = createContext<ReturnType<
  typeof threadMediaViewport
> | null>(null);

/** Observe media in window coordinates so pinned and inverted chat lists share the same bounds. */
export function threadMediaViewport(viewport: () => MeasurableView | null, schedule: () => void) {
  const pending = new Set<(top: number, bottom: number) => void>();
  let measuring = false;
  function refresh() {
    const view = viewport();
    if (!view || measuring || pending.size === 0) return;
    measuring = true;
    view.measureInWindow((_x, top, _width, height) => {
      measuring = false;
      if (height > 0) {
        for (const check of pending) check(top, top + height);
      }
    });
  }

  function requestRefresh() {
    if (pending.size > 0) schedule();
  }

  function observe(element: MeasurableView, onVisible: () => void) {
    function check(top: number, bottom: number) {
      element.measureInWindow((_x, y, _width, height) => {
        if (height > 0 && y < bottom && y + height > top && pending.delete(check)) {
          onVisible();
        }
      });
    }
    pending.add(check);
    requestRefresh();
    return () => {
      pending.delete(check);
    };
  }

  return { observe, refresh, requestRefresh };
}

export function useThreadMediaViewport(ref: RefObject<MeasurableView | null>) {
  const quietAfter = useRef<number | null>(null);
  const [check, setCheck] = useState<{ delay: number } | null>(null);
  const viewport = useMemo(
    () =>
      threadMediaViewport(
        () => ref.current,
        () => {
          const at = performance.now() + VIEWPORT_QUIET_MS;
          // Once armed, scroll events only move the deadline without rerendering the list.
          if (quietAfter.current === null) setCheck({ delay: VIEWPORT_QUIET_MS });
          quietAfter.current = at;
        },
      ),
    [ref],
  );

  useTimeout(
    () => {
      const at = quietAfter.current;
      const remaining = at === null ? 0 : at - performance.now();
      if (remaining > 0) {
        setCheck({ delay: Math.ceil(remaining) });
        return;
      }
      quietAfter.current = null;
      setCheck(null);
      viewport.refresh();
    },
    check?.delay ?? null,
    check,
  );
  return viewport;
}
