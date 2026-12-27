import { useTimeout } from "@rakazo/chat-ui/hooks";
import { createContext, useEffect, useRef, useState } from "react";
import type { ViewInstance } from "react-native";

type Bounds = Pick<ReturnType<ViewInstance["getBoundingClientRect"]>, "top" | "bottom" | "height">;
type MeasurableView = { getBoundingClientRect(): Bounds };
const VIEWPORT_QUIET_MS = 80;

export const ThreadMediaViewportContext = createContext<ReturnType<
  typeof threadMediaViewport
> | null>(null);

/** Observe media in window coordinates so pinned and inverted chat lists share the same bounds. */
export function threadMediaViewport(viewport: () => MeasurableView | null) {
  const pending = new Set<(top: number, bottom: number) => void>();
  let schedule: (() => void) | undefined;
  function refresh() {
    if (pending.size === 0) return;
    const bounds = viewport()?.getBoundingClientRect();
    if (!bounds || bounds.height <= 0) return;
    for (const check of pending) check(bounds.top, bounds.bottom);
  }

  function requestRefresh() {
    if (pending.size > 0) schedule?.();
  }

  function scheduleWith(callback: () => void) {
    schedule = callback;
    requestRefresh();
    return () => {
      schedule = undefined;
    };
  }

  /** Reports the first time `element` is in view, or with `onHidden` where it is at every check. */
  function observe(element: MeasurableView, onVisible: () => void, onHidden?: () => void) {
    function check(top: number, bottom: number) {
      const bounds = element.getBoundingClientRect();
      if (bounds.height > 0 && bounds.top < bottom && bounds.bottom > top) {
        if (!onHidden) pending.delete(check);
        onVisible();
      } else {
        onHidden?.();
      }
    }
    pending.add(check);
    requestRefresh();
    return () => {
      pending.delete(check);
    };
  }

  return { observe, refresh, requestRefresh, scheduleWith };
}

/** Keep timer updates out of the chat list's render path. */
export function ThreadMediaViewportIdleCheck({
  viewport,
}: {
  viewport: ReturnType<typeof threadMediaViewport>;
}) {
  const quietAfter = useRef<number | null>(null);
  const [check, setCheck] = useState<{ delay: number } | null>(null);
  useEffect(
    () =>
      viewport.scheduleWith(() => {
        if (quietAfter.current === null) setCheck({ delay: VIEWPORT_QUIET_MS });
        quietAfter.current = performance.now() + VIEWPORT_QUIET_MS;
      }),
    [viewport],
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
  return null;
}
