// @vitest-environment jsdom
import { localDateKey } from "@rakazo/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useCalendarWindow } from "./calendar-window";

it.each([false, true])("resumes after midnight with an explicit event window: %s", async (jump) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  const container = document.createElement("div");
  const root = createRoot(container);
  function Calendar({ foreground }: { foreground: boolean }) {
    const { windowStart, setEventDay } = useCalendarWindow(true, foreground);
    return (
      <button type="button" onClick={() => setEventDay(new Date(2026, 4, 1))}>
        {localDateKey(windowStart)}
      </button>
    );
  }
  try {
    vi.setSystemTime(new Date(2026, 2, 7, 22));
    await act(async () => root.render(<Calendar foreground />));
    if (jump) await act(async () => container.querySelector("button")!.click());
    await act(async () => root.render(<Calendar foreground={false} />));
    vi.setSystemTime(new Date(2026, 2, 8, 9));
    await act(async () => root.render(<Calendar foreground />));
    expect(container.textContent).toBe(jump ? "2026-05-01" : "2026-03-08");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
