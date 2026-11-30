import { expect, it, vi } from "vitest";
import { threadMediaViewport } from "./thread-media-viewport";

it("loads a video only when it enters the chat viewport", () => {
  const viewport = threadMediaViewport(() => ({
    measureInWindow: (measure) => measure(0, 100, 360, 500),
  }));
  let y = 650;
  const onVisible = vi.fn();
  viewport.observe({ measureInWindow: (measure) => measure(0, y, 320, 180) }, onVisible);
  expect(onVisible).not.toHaveBeenCalled();

  y = 550;
  viewport.refresh();
  viewport.refresh();
  expect(onVisible).toHaveBeenCalledTimes(1);
});
