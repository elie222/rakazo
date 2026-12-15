import { deferred, flush } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import type { Point } from "./point-geometry.js";
import { createPointSession } from "./point-session.js";
import type { HitOutcome, PickTarget } from "./point-target.js";

function target(key: string, x: number): PickTarget {
  return {
    key,
    rect: { x, y: 0, width: 100, height: 20 },
    windowKey: "7:mail",
    source: { app: "Mail", role: "message", label: key },
  };
}

function setup() {
  const calls: { point: Point; done: (outcome: HitOutcome) => void; signal: AbortSignal }[] = [];
  const events = { hover: vi.fn(), picks: vi.fn(), compose: vi.fn(), capture: vi.fn() };
  const session = createPointSession({
    hitTest: (point, signal) => {
      const result = deferred<HitOutcome>();
      calls.push({ point, done: result.resolve, signal });
      return result.promise;
    },
    timeoutMs: 300,
    events,
  });
  return { session, calls, events };
}

describe("Point and Ask session", () => {
  it("runs one hit test at a time, then only for the newest pointer", async () => {
    const { session, calls } = setup();
    session.pointer({ x: 10, y: 5 });
    session.pointer({ x: 400, y: 5 });
    session.pointer({ x: 500, y: 5 });
    expect(calls).toHaveLength(1);
    calls[0]!.done({ kind: "target", target: target("first", 0) });
    await flush();
    expect(calls.map((call) => call.point)).toEqual([
      { x: 10, y: 5 },
      { x: 500, y: 5 },
    ]);
  });

  it("drops a result the pointer has left, so a click never picks a stale target", async () => {
    const { session, calls, events } = setup();
    session.pointer({ x: 10, y: 5 });
    session.pointer({ x: 400, y: 5 });
    calls[0]!.done({ kind: "target", target: target("stale", 0) });
    await flush();
    expect(events.hover).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "target" }));
    expect(session.picks).toEqual([]);
    session.pointer({ x: 400, y: 5 }, false);

    calls[1]!.done({ kind: "target", target: target("current", 350) });
    await flush();
    expect(session.picks).toEqual([]);
    calls[2]!.done({ kind: "target", target: target("current", 350) });
    await flush();
    expect(events.picks).toHaveBeenLastCalledWith([expect.objectContaining({ key: "current" })]);
    expect(session.phase).toBe("composing");
  });

  it("cannot pick the old hover while the next hit is running", async () => {
    const { session, calls } = setup();
    session.pointer({ x: 10, y: 5 });
    calls[0]!.done({ kind: "target", target: target("old", 0) });
    await flush();
    session.pointer({ x: 210, y: 5 }, false);
    expect(session.picks).toEqual([]);
    session.compose();
    calls[1]!.done({ kind: "target", target: target("cancelled", 200) });
    await flush();
    expect(session.phase).toBe("composing");
    expect(session.picks).toEqual([]);
  });

  it("hands a window region to capture instead of picking it without a screenshot", async () => {
    const { session, calls, events } = setup();
    const region = target("window", 0);
    region.source = { app: "Mail", role: "region", label: "Inbox" };
    session.pointer({ x: 5, y: 5 }, false);
    calls[0]!.done({ kind: "target", target: region });
    await flush();
    expect(events.capture).toHaveBeenCalledWith(region, false, { x: 5, y: 5 });
    expect(session.picks).toEqual([]);
    expect(session.phase).toBe("picking");
  });

  it("treats a hit test past its deadline as uncertain", async () => {
    vi.useFakeTimers();
    try {
      const { session, calls, events } = setup();
      session.pointer({ x: 10, y: 5 }, false);
      vi.advanceTimersByTime(300);
      expect(calls[0]!.signal.aborted).toBe(true);
      calls[0]!.done({ kind: "target", target: target("late", 0) });
      await vi.runAllTimersAsync();
      expect(events.hover).toHaveBeenLastCalledWith({ kind: "refused", reason: "uncertain" });
      expect(session.picks).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps separate picks with Cmd or Ctrl, and discards them all when it ends", async () => {
    const { session, calls } = setup();
    for (const [index, x] of [0, 200].entries()) {
      session.pointer({ x: x + 5, y: 5 }, true);
      calls[index]!.done({ kind: "target", target: target(`pick-${index}`, x) });
      await flush();
    }
    expect(session.phase).toBe("picking");
    expect(session.picks.map((pick) => pick.key)).toEqual(["pick-0", "pick-1"]);
    session.end();
    expect(session.picks).toEqual([]);
    session.pointer({ x: 5, y: 5 });
    expect(calls).toHaveLength(2);
  });

  it("shows a finished hover while the pointer keeps moving, but never clicks it", async () => {
    const { session, calls, events } = setup();
    session.pointer({ x: 10, y: 5 });
    session.pointer({ x: 20, y: 5 }, false);
    const hovered: HitOutcome = { kind: "target", target: target("row", 0) };
    calls[0]!.done(hovered);
    await flush();
    expect(events.hover).toHaveBeenLastCalledWith(hovered);
    expect(session.picks).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("opens the composer on a plain click at the pick limit, and frees its picks once composing", async () => {
    const { session, calls, events } = setup();
    for (let index = 0; index < 8; index++) {
      session.pointer({ x: index * 200 + 5, y: 5 }, true);
      calls[index]!.done({ kind: "target", target: target(`pick-${index}`, index * 200) });
      await flush();
    }
    expect(session.picks).toHaveLength(8);
    session.pointer({ x: 1805, y: 5 }, false);
    calls[8]!.done({ kind: "target", target: target("ninth", 1800) });
    await flush();
    expect(events.picks).toHaveBeenCalledTimes(8);
    expect(events.compose).toHaveBeenCalledTimes(1);
    expect(session.picks).toEqual([]);
  });
});
