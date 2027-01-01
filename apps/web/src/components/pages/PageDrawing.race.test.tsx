// @vitest-environment ctrl-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PageDrawing, usePageDrawing } from "./PageDrawing";

it("keeps drawing and timeout mutually exclusive when both updates are batched", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  let drawing!: ReturnType<typeof usePageDrawing>;
  function Page() {
    drawing = usePageDrawing("A");
    return null;
  }
  try {
    await act(async () => root.render(<Page />));
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      drawing.onDrawn();
    });
    expect(drawing.drawn).toBe(true);
    expect(drawing.stalled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
