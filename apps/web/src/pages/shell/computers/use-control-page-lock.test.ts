// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPointerKindForTests } from "../../../lib/computers/pointer-kind";
import {
  useControlBackGuard,
  useControlPageLock,
  useScreenWakeLock,
} from "./use-control-page-lock";

let container: HTMLDivElement;
let root: Root;

function Lock({ active }: { active: boolean }) {
  useControlPageLock(active);
  return null;
}

function Wake({ active }: { active: boolean }) {
  useScreenWakeLock(active);
  return null;
}

let guard!: ReturnType<typeof useControlBackGuard>;
function Guard({ active }: { active: boolean }) {
  guard = useControlBackGuard(active);
  return null;
}

const show = (type: typeof Lock | typeof Wake | typeof Guard, active: boolean) =>
  act(async () => root.render(createElement(type, { active })));

function expectLocked(element: HTMLElement) {
  for (const [name, value] of Object.entries({
    "overflow-x": "hidden",
    "overflow-y": "hidden",
    "overscroll-behavior-x": "none",
    "overscroll-behavior-y": "none",
  })) {
    expect(element.style.getPropertyValue(name)).toBe(value);
    expect(element.style.getPropertyPriority(name)).toBe("important");
  }
}

function viewportMeta() {
  return document.head.querySelector<HTMLMetaElement>('meta[name="viewport"]');
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("coarse"),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  resetPointerKindForTests();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  viewportMeta()?.remove();
  document.documentElement.removeAttribute("style");
  document.body.removeAttribute("style");
  vi.unstubAllGlobals();
});

describe("useControlPageLock", () => {
  it("restores the page's exact styles and viewport meta after control", async () => {
    const html = document.documentElement;
    html.style.setProperty("overflow", "scroll", "important");
    document.body.style.overscrollBehavior = "contain";
    const meta = document.createElement("meta");
    meta.name = "viewport";
    meta.content = "width=device-width, initial-scale=1.0, viewport-fit=cover";
    document.head.append(meta);
    const htmlBefore = html.getAttribute("style");
    const bodyBefore = document.body.getAttribute("style");

    await show(Lock, true);
    for (const element of [html, document.body]) expectLocked(element);
    expect(meta.content).toContain("viewport-fit=cover");
    expect(meta.content).toContain("maximum-scale=1");
    expect(meta.content).toContain("user-scalable=no");

    await show(Lock, false);
    expect(html.getAttribute("style")).toBe(htmlBefore);
    expect(document.body.getAttribute("style")).toBe(bodyBefore);
    expect(meta.content).toBe("width=device-width, initial-scale=1.0, viewport-fit=cover");
  });

  it.each([
    "overflow-x: hidden",
    "overflow-y: scroll",
    "overscroll-behavior-y: contain",
    "overflow-x: hidden; overflow-y: auto",
    "overflow-y: scroll !important; color: red",
  ])("restores a page that set only %s", async (inline) => {
    const elements = [document.documentElement, document.body];
    for (const element of elements) element.setAttribute("style", inline);
    await show(Lock, true);
    for (const element of elements) expectLocked(element);
    await show(Lock, false);
    for (const element of elements) expect(element.getAttribute("style")).toBe(inline);
  });

  it("restores each value and keeps a style the page set during control", async () => {
    const html = document.documentElement;
    html.setAttribute("style", "overflow-y: scroll !important");
    await show(Lock, true);
    html.style.setProperty("color", "red");
    await show(Lock, false);
    expect(html.style.getPropertyValue("overflow-y")).toBe("scroll");
    expect(html.style.getPropertyPriority("overflow-y")).toBe("important");
    expect(html.style.getPropertyValue("overflow-x")).toBe("");
    expect(html.style.getPropertyValue("color")).toBe("red");
  });

  it("leaves no style attribute or viewport meta on a page that had none", async () => {
    await show(Lock, true);
    expect(viewportMeta()?.content).toContain("user-scalable=no");
    await act(async () => root.unmount());
    root = createRoot(container);
    expect(document.documentElement.hasAttribute("style")).toBe(false);
    expect(document.body.hasAttribute("style")).toBe(false);
    expect(viewportMeta()).toBeNull();
  });

  it("does nothing for a wheel over the floating controls", async () => {
    await show(Lock, true);
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true });
    container.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    await show(Lock, false);
    const after = new WheelEvent("wheel", { bubbles: true, cancelable: true });
    container.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });

  it("lets the wheel scroll a panel that overflows, but never zoom it", async () => {
    const panel = document.createElement("div");
    panel.style.overflowY = "auto";
    Object.defineProperty(panel, "scrollHeight", { value: 600, configurable: true });
    Object.defineProperty(panel, "clientHeight", { value: 300, configurable: true });
    const row = document.createElement("button");
    panel.append(row);
    document.body.append(panel);
    try {
      await show(Lock, true);
      const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 40 });
      row.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(false);
      const zoom = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: 40,
        ctrlKey: true,
      });
      row.dispatchEvent(zoom);
      expect(zoom.defaultPrevented).toBe(true);
      // Sideways there is nothing to scroll.
      const sideways = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 40 });
      row.dispatchEvent(sideways);
      expect(sideways.defaultPrevented).toBe(true);
    } finally {
      panel.remove();
    }
  });

  it("stops the wheel over a panel whose rows all fit", async () => {
    const panel = document.createElement("div");
    panel.style.overflowY = "auto";
    Object.defineProperty(panel, "scrollHeight", { value: 300, configurable: true });
    Object.defineProperty(panel, "clientHeight", { value: 300, configurable: true });
    await show(Lock, true);
    container.append(panel);
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 40 });
    panel.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
  });

  it("cancels the iOS pinch gesture, which ignores the viewport meta", async () => {
    await show(Lock, true);
    const gesture = new Event("gesturestart", { bubbles: true, cancelable: true });
    container.dispatchEvent(gesture);
    expect(gesture.defaultPrevented).toBe(true);
  });
});

describe("useScreenWakeLock", () => {
  function stubWakeLock(request: () => Promise<WakeLockSentinel>) {
    const wakeLock = { request: vi.fn(request) };
    Object.defineProperty(navigator, "wakeLock", { value: wakeLock, configurable: true });
    return wakeLock;
  }
  const sentinel = () =>
    ({ released: false, release: vi.fn(async () => undefined) }) as unknown as WakeLockSentinel;
  const setVisibility = (value: DocumentVisibilityState) =>
    Object.defineProperty(document, "visibilityState", { value, configurable: true });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "wakeLock");
    setVisibility("visible");
  });

  it("holds the lock in control, takes it again when visible, and lets it go", async () => {
    const first = sentinel();
    const second = sentinel();
    const wakeLock = stubWakeLock(
      vi
        .fn<() => Promise<WakeLockSentinel>>()
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(second),
    );
    await show(Wake, true);
    expect(wakeLock.request).toHaveBeenCalledWith("screen");

    // The browser drops the lock while the page is hidden.
    (first as { released: boolean }).released = true;
    setVisibility("hidden");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(wakeLock.request).toHaveBeenCalledTimes(1);
    setVisibility("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(wakeLock.request).toHaveBeenCalledTimes(2);

    await show(Wake, false);
    expect(second.release).toHaveBeenCalledOnce();
  });

  it("ignores a refused lock", async () => {
    const wakeLock = stubWakeLock(async () => {
      throw new DOMException("denied", "NotAllowedError");
    });
    await show(Wake, true);
    expect(wakeLock.request).toHaveBeenCalledOnce();
  });

  it("takes no lock on a computer with a mouse, which keeps its own sleep and idle lock", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const wakeLock = stubWakeLock(async () => sentinel());
    await show(Wake, true);
    setVisibility("hidden");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    setVisibility("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(wakeLock.request).not.toHaveBeenCalled();
  });

  it("lets the lock go once a mouse moves on a touchscreen laptop, and takes none again", async () => {
    const held = sentinel();
    const wakeLock = stubWakeLock(async () => held);
    await show(Wake, true);
    expect(wakeLock.request).toHaveBeenCalledOnce();
    await act(async () =>
      window.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse" })),
    );
    expect(held.release).toHaveBeenCalledOnce();
    await show(Wake, false);
    await show(Wake, true);
    setVisibility("hidden");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    setVisibility("visible");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(wakeLock.request).toHaveBeenCalledOnce();
  });

  it("keeps the lock on a phone with a mouse plugged in, so its screen does not sleep", async () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/131.0 Mobile Safari/537.36",
      configurable: true,
    });
    try {
      const first = sentinel();
      const wakeLock = stubWakeLock(
        vi
          .fn<() => Promise<WakeLockSentinel>>()
          .mockResolvedValueOnce(first)
          .mockResolvedValue(sentinel()),
      );
      await show(Wake, true);
      await act(async () =>
        window.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse" })),
      );
      expect(first.release).not.toHaveBeenCalled();
      (first as { released: boolean }).released = true;
      setVisibility("hidden");
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      setVisibility("visible");
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      expect(wakeLock.request).toHaveBeenCalledTimes(2);
    } finally {
      Reflect.deleteProperty(navigator, "userAgent");
    }
  });

  it("keeps the lock for a finger or a pen", async () => {
    const held = sentinel();
    const wakeLock = stubWakeLock(async () => held);
    await show(Wake, true);
    for (const pointerType of ["touch", "pen"]) {
      await act(async () => window.dispatchEvent(new PointerEvent("pointermove", { pointerType })));
    }
    expect(wakeLock.request).toHaveBeenCalledOnce();
    expect(held.release).not.toHaveBeenCalled();
  });

  it("takes no lock in the desktop app on a touch screen", async () => {
    window.rakazoDesktop = {} as NonNullable<Window["rakazoDesktop"]>;
    try {
      const wakeLock = stubWakeLock(async () => sentinel());
      await show(Wake, true);
      expect(wakeLock.request).not.toHaveBeenCalled();
    } finally {
      delete window.rakazoDesktop;
    }
  });

  it("releases a lock granted after control already ended", async () => {
    const late = sentinel();
    const grant = deferred<WakeLockSentinel>();
    stubWakeLock(() => grant.promise);
    await show(Wake, true);
    await show(Wake, false);
    await act(async () => grant.resolve(late));
    expect(late.release).toHaveBeenCalledOnce();
  });
});

describe("useControlBackGuard", () => {
  const depth = () => window.history.state?.rakazoControlBack;
  const atTop = () => depth() === 2;
  const landed = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true));
  /** Resolves once history has moved `count` times: the Back, then the return to the top. */
  const moves = (count: number) =>
    new Promise<void>((resolve) => {
      let left = count;
      const onPop = () => {
        left -= 1;
        if (left > 0) return;
        window.removeEventListener("popstate", onPop);
        resolve();
      };
      window.addEventListener("popstate", onPop);
    });
  const pressBack = () =>
    act(async () => {
      const returned = moves(2);
      window.history.back();
      await returned;
    });

  beforeEach(() => {
    window.history.replaceState({ idx: 3, key: "base" }, "");
  });

  afterEach(async () => {
    await show(Guard, false);
    await act(async () => landed(() => depth() === undefined));
  });

  it("adds two entries for Back and removes them when control ends", async () => {
    const before = window.history.length;
    await show(Guard, true);
    expect(atTop()).toBe(true);
    expect(window.history.state.idx).toBe(3);
    expect(window.history.length).toBe(before + 2);
    await show(Guard, false);
    await act(async () => landed(() => depth() === undefined));
    expect(window.history.state).toEqual({ idx: 3, key: "base" });
  });

  it("asks on Back, stays on Cancel, and asks again on the next Back", async () => {
    await show(Guard, true);
    await pressBack();
    expect(guard.asking).toBe(true);
    expect(atTop()).toBe(true);
    await act(async () => guard.stay());
    expect(guard.asking).toBe(false);
    expect(atTop()).toBe(true);
    await pressBack();
    expect(guard.asking).toBe(true);
    await show(Guard, false);
    expect(guard.asking).toBe(false);
    await act(async () => landed(() => depth() === undefined));
    expect(window.history.state.key).toBe("base");
  });

  it("still asks on a touchscreen laptop once a mouse moved, since a swipe can still go Back", async () => {
    await show(Guard, true);
    await act(async () =>
      window.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse" })),
    );
    expect(atTop()).toBe(true);
    await pressBack();
    expect(guard.asking).toBe(true);
  });

  it("keeps asking through repeated Back and never reaches the chat before it", async () => {
    window.history.replaceState({ idx: 2, key: "other-chat" }, "");
    window.history.pushState({ idx: 3, key: "base" }, "");
    const before = window.history.length;
    await show(Guard, true);
    await pressBack();
    await pressBack();
    await pressBack();
    expect(guard.asking).toBe(true);
    expect(atTop()).toBe(true);
    expect(window.history.state.key).toBe("base");
    // Returning to the top only moves through entries; none is added after the first two.
    expect(window.history.length).toBe(before + 2);
    await act(async () => guard.stay());
    expect(atTop()).toBe(true);
    await show(Guard, false);
    await act(async () => landed(() => depth() === undefined));
    expect(window.history.state.key).toBe("base");
  });

  it("survives two Back presses in the same moment", async () => {
    window.history.replaceState({ idx: 2, key: "other-chat" }, "");
    window.history.pushState({ idx: 3, key: "base" }, "");
    await show(Guard, true);
    await act(async () => {
      window.history.back();
      window.history.back();
      await landed(() => guard.asking && atTop());
    });
    expect(window.history.state.key).toBe("base");
  });

  it("removes the entries when the answer ends control with the question open", async () => {
    await show(Guard, true);
    await pressBack();
    await act(async () => guard.answer(async () => undefined));
    await show(Guard, false);
    await act(async () => landed(() => depth() === undefined));
    expect(window.history.state).toEqual({ idx: 3, key: "base" });
  });

  it("leaves history alone on a device that is not a phone", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    await show(Guard, true);
    expect(depth()).toBeUndefined();
  });

  it("does not take a route the person moved to", async () => {
    await show(Guard, true);
    window.history.pushState({ idx: 4, key: "next" }, "");
    await show(Guard, false);
    expect(window.history.state.key).toBe("next");
    window.history.replaceState({ idx: 3, key: "base" }, "");
  });

  it("does not ask when control ends and starts again before the entries are gone", async () => {
    await show(Guard, true);
    await show(Guard, false);
    await show(Guard, true);
    await act(async () => landed(atTop));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(atTop()).toBe(true);
    expect(guard.asking).toBe(false);
  });
});
