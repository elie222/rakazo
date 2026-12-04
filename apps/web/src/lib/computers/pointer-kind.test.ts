// @vitest-environment jsdom

import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  noteMousePointer,
  readTouchLayout,
  resetPointerKindForTests,
  useTouchLayout,
} from "./pointer-kind";

let container: HTMLDivElement;
let root: Root;
const mediaListeners = new Set<() => void>();
let coarse = true;

function Layout() {
  return createElement("output", { "data-touch": String(useTouchLayout()) });
}

const shown = () => container.querySelector("output")?.getAttribute("data-touch");

const point = (pointerType: string, type = "pointermove") =>
  act(async () => {
    window.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType }));
  });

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

it("leaves touch at a mouse press too", async () => {
  await point("mouse", "pointerdown");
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

it("keeps nothing, so the next page load starts from the browser's guess again", async () => {
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  await point("mouse");
  expect(setItem).not.toHaveBeenCalled();
  expect(localStorage.length).toBe(0);
  expect(sessionStorage.length).toBe(0);
  // A new page load is a fresh module: the same as a reset.
  resetPointerKindForTests();
  await act(async () => {
    for (const listener of [...mediaListeners]) listener();
  });
  expect(shown()).toBe("true");
});
