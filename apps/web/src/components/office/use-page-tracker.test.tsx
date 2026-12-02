// @vitest-environment jsdom

import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePageTracker } from "./use-page-tracker";

let report: (entries: Partial<IntersectionObserverEntry>[]) => void;
let tracker: ReturnType<typeof usePageTracker>;
let host: HTMLDivElement;
let root: Root;

function Pages() {
  tracker = usePageTracker(3);
  return (
    <section ref={tracker.scroller} onWheel={tracker.release}>
      {[0, 1, 2].map((index) => (
        <div key={index} ref={tracker.register(index)} />
      ))}
    </section>
  );
}

/** Says how much of each page is on screen, as the browser's observer would. */
function onScreen(heights: number[]) {
  const pages = Array.from(host.querySelectorAll("section > div"));
  act(() =>
    report(
      heights.map((height, index) => ({
        target: pages[index],
        isIntersecting: height > 0,
        intersectionRect: { height } as DOMRectReadOnly,
      })),
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: typeof report) {
        report = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<Pages />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows the page with the most of itself on screen", () => {
  onScreen([100, 500, 0]);
  expect(tracker.page).toBe(2);
});

it("keeps a short last page gone to as the page shown, until the reader scrolls", () => {
  act(() => tracker.goTo(3));
  // Scrolled as far as it goes, the last page shows less of itself than the one above it.
  onScreen([0, 500, 200]);
  expect(tracker.page).toBe(3);

  act(() =>
    host.querySelector("section")?.dispatchEvent(new WheelEvent("wheel", { bubbles: true })),
  );
  onScreen([0, 520, 180]);
  expect(tracker.page).toBe(2);
});

it("lets the page in view decide once the page gone to has left the screen", () => {
  act(() => tracker.goTo(1));
  onScreen([0, 300, 400]);
  expect(tracker.page).toBe(3);
});
