import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ readings: [] as unknown[] }));
vi.mock("../api/api", () => ({ rpc: async () => api.readings.shift() }));
vi.mock("../api/api-live", () => ({ pageSourceTicks: () => ({}) }));
vi.mock("../platform/app-foreground", () => ({
  currentForeground: () => true,
  isForegroundState: () => true,
  subscribeAppState: () => () => {},
}));

import { createPageSourceReader } from "./page-source";

const PAGE = { id: "page-1", version: 2 };
const asOf = "2026-10-31T12:00:00.000Z";

type Frame = { type: "tick" | "heartbeat"; everySeconds?: number };

/** The server's stream: open until aborted, and yields what `send` gives it. */
function setup(startsForeground = true) {
  const frames: Frame[] = [];
  const opened: AbortSignal[] = [];
  let wake = deferred();
  let foreground = startsForeground;
  const listeners = new Set<(foreground: boolean) => void>();
  const clock = vi.spyOn(Date, "now");
  const ticks = (_page: unknown, _id: string, signal: AbortSignal) => {
    opened.push(signal);
    signal.addEventListener("abort", () => wake.resolve());
    return (async function* () {
      while (!signal.aborted) {
        await wake.promise;
        wake = deferred();
        while (frames.length) yield frames.shift()!;
      }
    })();
  };
  const controller = new AbortController();
  const read = createPageSourceReader(PAGE, controller.signal, {
    ticks: ticks as never,
    foreground: {
      now: () => foreground,
      watch: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  return {
    read,
    controller,
    opened,
    listeners,
    tick() {
      clock.mockReturnValue(Date.now() + 120_000);
      frames.push({ type: "tick", everySeconds: 60 });
      wake.resolve();
    },
    setForeground(next: boolean) {
      foreground = next;
      for (const listener of listeners) listener(next);
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("a mobile page's live source", () => {
  it("reads again on the server's signal and passes the reading on", async () => {
    const host = setup();
    api.readings.push({ value: 1, asOf }, { value: 2, asOf });
    const push = vi.fn();
    expect(await host.read("sales", push)).toEqual({ value: 1, asOf });
    await flush();
    host.tick();
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith({ value: 2, asOf }));
    host.controller.abort();
  });

  it("does not follow a source the page only reads once", async () => {
    const host = setup();
    api.readings.push({ value: 1, asOf });
    await host.read("sales");
    await flush();
    expect(host.opened).toEqual([]);
    host.controller.abort();
  });

  it("stops following when the screen closes, and drops a reading that lands after", async () => {
    const host = setup();
    api.readings.push({ value: 1, asOf });
    await host.read("sales", vi.fn());
    await flush();
    expect(host.opened[0]?.aborted).toBe(false);
    host.controller.abort();
    await flush();
    expect(host.opened[0]?.aborted).toBe(true);
    api.readings.push({ value: 9, asOf });
    expect(await host.read("sales")).toEqual({ error: "failed" });
  });

  it("closes the stream in the background, opens it again in the foreground", async () => {
    const host = setup();
    api.readings.push({ value: 1, asOf });
    const push = vi.fn();
    await host.read("sales", push);
    await flush();
    host.setForeground(false);
    await flush();
    expect(host.opened[0]?.aborted).toBe(true);
    host.setForeground(true);
    await flush();
    expect(host.opened).toHaveLength(2);
    expect(host.opened[1]?.aborted).toBe(false);
    host.controller.abort();
    expect(host.listeners.size).toBe(0);
  });

  it("opens nothing while the app starts in the background", async () => {
    const host = setup(false);
    api.readings.push({ value: 1, asOf });
    await host.read("sales", vi.fn());
    await flush();
    expect(host.opened).toEqual([]);
    host.controller.abort();
  });
});
