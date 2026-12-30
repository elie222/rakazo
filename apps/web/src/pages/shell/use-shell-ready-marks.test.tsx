// @vitest-environment ctrl-dom
import { performance } from "node:perf_hooks";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useShellReadyMarks } from "./use-shell-ready-marks";

function Shell({ ready }: { ready: boolean }) {
  useShellReadyMarks({
    active: { id: "bot" },
    botsLoaded: true,
    snapshotBotId: ready ? "bot" : undefined,
    ready,
  });
  return null;
}

it("waits for a ready shell to survive to a frame before reporting its paint", () => {
  performance.clearMarks();
  vi.stubGlobal("performance", performance);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  const root = createRoot(document.createElement("div"));
  const painted = () => performance.getEntriesByName("rk:renderer:shell-painted");
  const render = (ready: boolean) => act(() => root.render(createElement(Shell, { ready })));
  try {
    render(true);
    render(false);
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect(painted()).toHaveLength(0);
    render(true);
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    expect(painted()).toHaveLength(1);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
