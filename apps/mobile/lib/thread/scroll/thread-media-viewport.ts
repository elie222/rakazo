import { createContext } from "react";
import type { ViewInstance } from "react-native";

type MeasurableView = Pick<ViewInstance, "measureInWindow">;

export const ThreadMediaViewportContext = createContext<ReturnType<
  typeof threadMediaViewport
> | null>(null);

/** Observe media in window coordinates so pinned and inverted chat lists share the same bounds. */
export function threadMediaViewport(viewport: () => MeasurableView | null) {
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

  function observe(element: MeasurableView, onVisible: () => void) {
    function check(top: number, bottom: number) {
      element.measureInWindow((_x, y, _width, height) => {
        if (height > 0 && y < bottom && y + height > top && pending.delete(check)) {
          onVisible();
        }
      });
    }
    pending.add(check);
    refresh();
    return () => {
      pending.delete(check);
    };
  }

  return { observe, refresh };
}
