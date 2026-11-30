// @vitest-environment jsdom

import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { threadMediaViewport, useThreadMediaViewport } from "./thread-media-viewport";

it("loads a video only when it enters the chat viewport", () => {
  const viewport = threadMediaViewport(
    () => ({
      measureInWindow: (measure) => measure(0, 100, 360, 500),
    }),
    vi.fn(),
  );
  let y = 650;
  const onVisible = vi.fn();
  viewport.observe({ measureInWindow: (measure) => measure(0, y, 320, 180) }, onVisible);
  viewport.refresh();
  expect(onVisible).not.toHaveBeenCalled();

  y = 550;
  viewport.refresh();
  viewport.refresh();
  expect(onVisible).toHaveBeenCalledTimes(1);
});

it("coalesces scroll events into one viewport measurement after the list settles", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const measure = vi.fn((done: (x: number, y: number, width: number, height: number) => void) =>
    done(0, 100, 360, 500),
  );
  const ref = { current: { measureInWindow: measure } };
  let scroll = () => {};
  function List() {
    const viewport = useThreadMediaViewport(ref);
    useEffect(() => {
      scroll = viewport.requestRefresh;
      return viewport.observe({ measureInWindow: (done) => done(0, 700, 320, 180) }, () => {});
    }, [viewport]);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(List)));
    for (let event = 0; event < 5; event++) {
      await act(async () => {
        scroll();
        await vi.advanceTimersByTimeAsync(30);
      });
    }
    expect(measure).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(80));
    await act(async () => vi.advanceTimersByTimeAsync(80));
    expect(measure).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
