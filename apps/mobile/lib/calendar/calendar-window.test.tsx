// @vitest-environment ctrl-dom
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
    const { windowStart, setEventStart } = useCalendarWindow(true, foreground);
    return (
      <button type="button" onClick={() => setEventStart(new Date(2026, 4, 1))}>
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

it("reanchors the saved event to local midnight on resume after travel", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const event = new Date("2026-05-01T18:00:00Z");
  let calendar!: ReturnType<typeof useCalendarWindow>;
  function Calendar({ foreground }: { foreground: boolean }) {
    calendar = useCalendarWindow(true, foreground);
    return null;
  }
  try {
    vi.stubEnv("TZ", "UTC");
    await act(async () => root.render(<Calendar foreground />));
    await act(async () => calendar.setEventStart(event));
    await act(async () => root.render(<Calendar foreground={false} />));
    vi.stubEnv("TZ", "Asia/Tokyo");
    await act(async () => root.render(<Calendar foreground />));
    expect(calendar.windowStart.toISOString()).toBe("2026-05-01T15:00:00.000Z");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
