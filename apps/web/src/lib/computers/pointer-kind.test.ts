// @vitest-environment jsdom

import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  noteMousePointer,
  readPhoneDevice,
  readTouchLayout,
  resetPointerKindForTests,
  usePhoneDevice,
  useTouchLayout,
} from "./pointer-kind";

let container: HTMLDivElement;
let root: Root;
const mediaListeners = new Set<() => void>();
let coarse = true;

function Layout() {
  return createElement("output", {
    "data-touch": String(useTouchLayout()),
    "data-phone": String(usePhoneDevice()),
  });
}

const shown = () => container.querySelector("output")?.getAttribute("data-touch");
const phoneShown = () => container.querySelector("output")?.getAttribute("data-phone");

const point = (pointerType: string, type = "pointermove", buttons = 0) =>
  act(async () => {
    window.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType, buttons }));
  });

const SYSTEM = ["userAgent", "maxTouchPoints", "userAgentData"] as const;

/** The system the browser says it runs on. */
function runOn(system: { userAgent?: string; maxTouchPoints?: number; mobile?: boolean }) {
  if (system.userAgent !== undefined) {
    Object.defineProperty(navigator, "userAgent", { value: system.userAgent, configurable: true });
  }
  if (system.maxTouchPoints !== undefined) {
    Object.defineProperty(navigator, "maxTouchPoints", {
      value: system.maxTouchPoints,
      configurable: true,
    });
  }
  if (system.mobile !== undefined) {
    Object.defineProperty(navigator, "userAgentData", {
      value: { mobile: system.mobile },
      configurable: true,
    });
  }
}

const ANDROID_PHONE =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const IPAD_AS_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
const WINDOWS_LAPTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0";

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  coarse = true;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: coarse && query.includes("coarse"),
    addEventListener: (_type: string, listener: () => void) => mediaListeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => mediaListeners.delete(listener),
  }));
  resetPointerKindForTests();
  localStorage.clear();
  sessionStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(Layout)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  for (const name of SYSTEM) Reflect.deleteProperty(navigator, name);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("starts from the browser's guess, both ways", async () => {
  expect(shown()).toBe("true");
  expect(readTouchLayout()).toBe(true);
  coarse = false;
  await act(async () => {
    for (const listener of [...mediaListeners]) listener();
  });
  expect(shown()).toBe("false");
  expect(readTouchLayout()).toBe(false);
});

it("leaves touch for good once a mouse moves, whatever touches and the browser say later", async () => {
  await point("mouse");
  expect(shown()).toBe("false");
  expect(readTouchLayout()).toBe(false);
  await point("touch");
  await point("touch", "pointerdown");
  await point("pen");
  await act(async () => {
    for (const listener of [...mediaListeners]) listener();
  });
  expect(shown()).toBe("false");
  expect(readTouchLayout()).toBe(false);
});

it("waits for a mouse press to end and its click to land before leaving touch", async () => {
  vi.useFakeTimers();
  // The press starts on the layout it was aimed at, and holds it while a button is down.
  await point("mouse", "pointerdown", 1);
  expect(shown()).toBe("true");
  await point("mouse", "pointermove", 1);
  expect(shown()).toBe("true");
  // The click comes right after the press ends, in the same turn, on the same layout.
  await point("mouse", "pointerup");
  expect(shown()).toBe("true");
  expect(readTouchLayout()).toBe(true);
  await act(async () => vi.advanceTimersByTime(0));
  expect(shown()).toBe("false");
  expect(readTouchLayout()).toBe(false);
});

it("leaves touch at once for a mouse move with no button held", async () => {
  await point("mouse", "pointermove", 0);
  expect(shown()).toBe("false");
});

it("stays on touch for a finger or a pen", async () => {
  await point("touch");
  await point("touch", "pointerdown");
  await point("pen");
  await point("pen", "pointerdown");
  expect(shown()).toBe("true");
  expect(readTouchLayout()).toBe(true);
});

it("leaves touch when the screen says a mouse moved over it", async () => {
  await act(async () => noteMousePointer());
  expect(shown()).toBe("false");
});

it("only watches, so the mouse's own events go on as they were", async () => {
  const move = new PointerEvent("pointermove", {
    bubbles: true,
    cancelable: true,
    pointerType: "mouse",
  });
  const reached = vi.fn();
  document.body.addEventListener("pointermove", reached);
  await act(async () => document.body.dispatchEvent(move));
  document.body.removeEventListener("pointermove", reached);
  expect(move.defaultPrevented).toBe(false);
  expect(reached).toHaveBeenCalledOnce();
  expect(shown()).toBe("false");
});

it("keeps the mouse through a reload in the same tab, so the phone's layout never shows first", async () => {
  await point("mouse");
  expect(localStorage.length).toBe(0);
  // A reload in the same tab is a fresh module with the tab's session.
  await act(async () => resetPointerKindForTests({ keepTab: true }));
  expect(shown()).toBe("false");
  expect(readTouchLayout()).toBe(false);
});

it("reads the tab's mouse as the page loads again, and none in a new tab", async () => {
  sessionStorage.setItem("rakazo.pointerMouse", "1");
  vi.resetModules();
  const reloaded = await import("./pointer-kind");
  expect(reloaded.readTouchLayout()).toBe(false);
  sessionStorage.clear();
  vi.resetModules();
  const newTab = await import("./pointer-kind");
  expect(newTab.readTouchLayout()).toBe(true);
});

it("starts a new tab from the browser's guess again", async () => {
  await point("mouse");
  // A new tab is a fresh module with an empty session.
  await act(async () => resetPointerKindForTests());
  expect(shown()).toBe("true");
});

it("still works when the browser refuses the tab's storage", async () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("refused");
  });
  await point("mouse");
  expect(shown()).toBe("false");
  await act(async () => resetPointerKindForTests({ keepTab: true }));
  expect(shown()).toBe("true");
});

describe("a phone's own system", () => {
  it("counts a touchscreen laptop as a phone only until a mouse moves", async () => {
    runOn({ userAgent: WINDOWS_LAPTOP, maxTouchPoints: 10, mobile: false });
    await act(async () => resetPointerKindForTests());
    expect(phoneShown()).toBe("true");
    expect(readPhoneDevice()).toBe(true);
    await point("mouse");
    expect(phoneShown()).toBe("false");
    expect(readPhoneDevice()).toBe(false);
  });

  it("keeps a phone a phone with a mouse plugged in, though it is laid out for the mouse", async () => {
    for (const system of [
      { userAgent: ANDROID_PHONE },
      { userAgent: IPHONE },
      { userAgent: IPAD_AS_MAC, maxTouchPoints: 5 },
      { userAgent: WINDOWS_LAPTOP, mobile: true },
    ]) {
      for (const name of SYSTEM) Reflect.deleteProperty(navigator, name);
      runOn(system);
      await act(async () => resetPointerKindForTests());
      await point("mouse");
      expect(shown()).toBe("false");
      expect(phoneShown()).toBe("true");
      expect(readPhoneDevice()).toBe(true);
    }
  });

  it("goes by the browser's guess first, as before", async () => {
    runOn({ userAgent: ANDROID_PHONE });
    coarse = false;
    await act(async () => {
      for (const listener of [...mediaListeners]) listener();
    });
    expect(phoneShown()).toBe("false");
    expect(readPhoneDevice()).toBe(false);
  });

  it("takes a Mac with no touch screen for no phone", async () => {
    runOn({ userAgent: IPAD_AS_MAC, maxTouchPoints: 0 });
    await act(async () => resetPointerKindForTests());
    await point("mouse");
    expect(readPhoneDevice()).toBe(false);
  });
});
