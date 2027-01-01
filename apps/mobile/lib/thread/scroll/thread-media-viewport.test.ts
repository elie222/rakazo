// @vitest-environment ctrl-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ThreadMediaViewportIdleCheck, threadMediaViewport } from "./thread-media-viewport";

function bounds(top: number, height: number) {
  return { top, bottom: top + height, height };
}

it("loads a video only when it enters the chat viewport", () => {
  const viewport = threadMediaViewport(() => ({
    getBoundingClientRect: () => bounds(100, 500),
  }));
  let y = 650;
  const onVisible = vi.fn();
  viewport.observe({ getBoundingClientRect: () => bounds(y, 180) }, onVisible);
  viewport.refresh();
  expect(onVisible).not.toHaveBeenCalled();

  y = 550;
  viewport.refresh();
  viewport.refresh();
  expect(onVisible).toHaveBeenCalledTimes(1);
});

it("coalesces measurements until scrolling settles without rerendering the list", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const getBoundingClientRect = vi.fn(() => bounds(100, 500));
  const viewport = threadMediaViewport(() => ({ getBoundingClientRect }));
  viewport.observe({ getBoundingClientRect: () => bounds(700, 180) }, () => {});
  const List = vi.fn(() => createElement(ThreadMediaViewportIdleCheck, { viewport }));
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(List)));
    for (let event = 0; event < 5; event++) {
      await act(async () => {
        viewport.requestRefresh();
        await vi.advanceTimersByTimeAsync(30);
      });
    }
    expect(getBoundingClientRect).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(80));
    await act(async () => vi.advanceTimersByTimeAsync(80));
    expect(getBoundingClientRect).toHaveBeenCalledTimes(1);
    expect(List).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
