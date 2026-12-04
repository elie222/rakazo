import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePhoneDevice } from "../../../lib/computers/pointer-kind";
import { useMedia } from "../../../lib/pages/pages";
import { desktopBridge } from "../../../lib/platform/desktop";
import { useEventListener } from "../../../lib/use-event-listener";

// Longhands: a shorthand reads as empty when the page set only one of its sides.
const LOCKED_STYLES = {
  "overflow-x": "hidden",
  "overflow-y": "hidden",
  "overscroll-behavior-x": "none",
  "overscroll-behavior-y": "none",
};
const ZOOM_SETTING = /^(maximum-scale|minimum-scale|user-scalable)\s*=/i;
/** The entry marker on `history.state`, beside the router's: how far above the page it is. */
const BACK_ENTRY = "rakazoControlBack";
/** Two, so a Back while the question is open still lands on an entry of ours. */
const BACK_ENTRIES = 2;

/** Awaits work whose failure changes nothing here, such as a wake lock the browser refuses. */
export async function ignoreFailure<T>(attempt: PromiseLike<T> | undefined) {
  try {
    return await attempt;
  } catch {
    return undefined;
  }
}

/** Sets the locked styles on `element`; the returned function puts back what was there. */
function lockStyles(element: HTMLElement) {
  const { style } = element;
  const attribute = element.getAttribute("style");
  const serialized = style.cssText;
  const previous = Object.keys(LOCKED_STYLES).map((name) => ({
    name,
    value: style.getPropertyValue(name),
    priority: style.getPropertyPriority(name),
  }));
  for (const [name, value] of Object.entries(LOCKED_STYLES)) {
    style.setProperty(name, value, "important");
  }
  return () => {
    for (const { name, value, priority } of previous) {
      if (value) style.setProperty(name, value, priority);
      else style.removeProperty(name);
    }
    if (attribute === null) {
      if (style.length === 0) element.removeAttribute("style");
    } else if (style.cssText === serialized) {
      // Nothing else changed, so the page gets back its own text and not a rewritten form.
      element.setAttribute("style", attribute);
    }
  };
}

/** Turns off browser pinch zoom; the returned function puts the viewport meta back. */
function lockViewportZoom() {
  const existing = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  const meta = existing ?? document.createElement("meta");
  const previous = existing?.getAttribute("content") ?? null;
  const kept = (previous ?? "width=device-width, initial-scale=1")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !ZOOM_SETTING.test(part));
  meta.name = "viewport";
  meta.content = [...kept, "maximum-scale=1", "user-scalable=no"].join(", ");
  if (!existing) document.head.append(meta);
  return () => {
    if (!existing) meta.remove();
    else if (previous === null) meta.removeAttribute("content");
    else meta.setAttribute("content", previous);
  };
}

const SCROLLING_OVERFLOW = /^(auto|scroll|overlay)$/;

/** Whether `target` sits in a box with more content than room along the wheel's axis. */
function inScrollingBox(target: Element, wheel: WheelEvent) {
  const across = Math.abs(wheel.deltaX) > Math.abs(wheel.deltaY);
  for (let box: Element | null = target; box && box !== document.body; box = box.parentElement) {
    const style = getComputedStyle(box);
    const scrolls = across
      ? SCROLLING_OVERFLOW.test(style.overflowX) && box.scrollWidth > box.clientWidth
      : SCROLLING_OVERFLOW.test(style.overflowY) && box.scrollHeight > box.clientHeight;
    if (scrolls) return true;
  }
  return false;
}

/**
 * The goal box, and a panel too short for its rows such as More in a short window, scroll their
 * own content. Any other wheel, and any zoom, over the controls does nothing.
 */
function stopPageWheel(event: Event) {
  const wheel = event as WheelEvent;
  const { target } = wheel;
  const scrollsOwnContent =
    target instanceof Element && (target.closest("textarea") || inScrollingBox(target, wheel));
  if (!wheel.ctrlKey && scrollsOwnContent) return;
  event.preventDefault();
}

/** While `active`, the top-level page cannot scroll, bounce or browser-zoom. */
export function useControlPageLock(active: boolean): void {
  useLayoutEffect(() => {
    if (!active) return;
    const restore = [
      lockStyles(document.documentElement),
      lockStyles(document.body),
      lockViewportZoom(),
    ];
    return () => {
      for (const undo of restore) undo();
    };
  }, [active]);
  const page: EventTarget | null = active ? document : null;
  useEventListener(page, "wheel", stopPageWheel, { passive: false });
  // iOS ignores user-scalable=no.
  useEventListener(page, "gesturestart", (event) => event.preventDefault(), { passive: false });
}

/**
 * On a phone's browser, keeps the screen on while `control`. Browsers drop the lock on a hidden
 * page, so it is retaken. A computer with a mouse keeps its own display sleep and idle lock, which
 * hide the page, so control lapses when the person walks away. A touchscreen laptop counts as one
 * from the first move of its touchpad or mouse, which lets go of a lock already taken. A phone with
 * a mouse plugged in keeps the lock, since its screen still sleeps by itself.
 */
export function useScreenWakeLock(control: boolean): void {
  const phone = usePhoneDevice() && !desktopBridge();
  const active = control && phone;
  const held = useRef<WakeLockSentinel | null>(null);
  const session = useRef(0);

  const take = useCallback(async () => {
    const current = session.current;
    const sentinel = await ignoreFailure(navigator.wakeLock?.request("screen"));
    if (!sentinel) return;
    // Control ended while waiting, or another request already holds the lock.
    if (current !== session.current || (held.current && !held.current.released)) {
      void ignoreFailure(sentinel.release());
      return;
    }
    held.current = sentinel;
  }, []);

  useEffect(() => {
    if (!active) return;
    session.current += 1;
    void take();
    return () => {
      session.current += 1;
      const sentinel = held.current;
      held.current = null;
      if (sentinel) void ignoreFailure(sentinel.release());
    };
  }, [active, take]);

  useEventListener(active ? document : null, "visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (!held.current || held.current.released) void take();
  });
}

function backEntryDepth(): number {
  const depth = window.history.state?.[BACK_ENTRY];
  return typeof depth === "number" ? depth : 0;
}

function currentEntry() {
  return `${window.location.href} ${window.history.state?.key}`;
}

/** The entries copy the router's state, so moving between them is no navigation for it. */
function addBackEntries() {
  for (let depth = backEntryDepth() + 1; depth <= BACK_ENTRIES; depth += 1) {
    window.history.pushState({ ...window.history.state, [BACK_ENTRY]: depth }, "");
  }
}

/**
 * On a phone's browser, Back while `active` asks first. Two same-URL entries are added while the
 * tap that took control still counts for Chrome's history intervention, which skips entries added
 * without one. A Back then only moves within them and is walked back up, so no entry is added
 * later and repeated Back keeps asking. They are removed when control ends; after a route moved
 * past them, they are left where they are.
 */
export function useControlBackGuard(active: boolean) {
  // By the browser's own guess, so a touchscreen laptop used with a mouse still asks: a swipe on
  // its screen or touchpad can still go Back, and the guard is not taken down mid-control.
  const phone = useMedia("(pointer: coarse)") && !desktopBridge();
  const guarded = active && phone;
  const [asking, setAsking] = useState(false);
  const latestGuarded = useRef(guarded);
  useLayoutEffect(() => {
    latestGuarded.current = guarded;
  });
  /** The real entry under ours. */
  const page = useRef<string | null>(null);
  /** A `history.go` from here has not landed yet. */
  const moving = useRef(false);
  /** Control ended and its entries are still being removed. */
  const leaving = useRef(false);

  const move = useCallback((delta: number) => {
    moving.current = true;
    window.history.go(delta);
  }, []);

  const restoreEntries = useCallback(() => {
    if (!latestGuarded.current || moving.current) return;
    if (backEntryDepth() === 0) page.current = currentEntry();
    addBackEntries();
  }, []);

  useEffect(() => {
    if (!guarded) return;
    if (!leaving.current) restoreEntries();
    return () => {
      setAsking(false);
      if (moving.current) {
        leaving.current = true;
        return;
      }
      const depth = backEntryDepth();
      if (!depth) return;
      leaving.current = true;
      move(-depth);
    };
  }, [guarded, move, restoreEntries]);

  useEventListener(window, "popstate", () => {
    moving.current = false;
    const depth = backEntryDepth();
    if (leaving.current) {
      if (depth) {
        move(-depth);
        return;
      }
      leaving.current = false;
      restoreEntries();
      return;
    }
    if (!latestGuarded.current || depth === BACK_ENTRIES) return;
    setAsking(true);
    if (depth > 0 || currentEntry() === page.current) move(BACK_ENTRIES - depth);
  });

  /** Cancel: control goes on, and the next Back asks again. */
  const stay = useCallback(() => {
    setAsking(false);
    restoreEntries();
  }, [restoreEntries]);

  /** Runs the chosen release. If control survives it, the next Back still asks. */
  const answer = useCallback(
    async (release: () => Promise<void>) => {
      setAsking(false);
      try {
        await release();
      } finally {
        restoreEntries();
      }
    },
    [restoreEntries],
  );

  return { asking, stay, answer };
}
