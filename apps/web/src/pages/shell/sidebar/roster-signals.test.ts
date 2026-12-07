import { describe, expect, it, vi } from "vitest";
import { createRosterSignals } from "./roster-signals";

describe("createRosterSignals", () => {
  it("holds a signal that arrives during the first load until that load settles", () => {
    const refresh = vi.fn();
    const roster = createRosterSignals(refresh);
    roster.changed();
    roster.changed();
    expect(refresh).not.toHaveBeenCalled();
    roster.firstLoadSettled();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("keeps the member's own signal through the first load, so a hidden tab still reads it", () => {
    const refresh = vi.fn();
    const roster = createRosterSignals(refresh);
    roster.changed();
    roster.changed(true);
    roster.firstLoadSettled();
    expect(refresh).toHaveBeenCalledWith(true);
  });

  it("passes the scope of each later signal", () => {
    const refresh = vi.fn();
    const roster = createRosterSignals(refresh);
    roster.firstLoadSettled();
    roster.changed();
    roster.changed(true);
    expect(refresh.mock.calls).toEqual([[false], [true]]);
  });

  it("re-reads nothing extra when no signal came during the first load", () => {
    const refresh = vi.fn();
    const roster = createRosterSignals(refresh);
    roster.firstLoadSettled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("re-reads on each later signal, including the one a reconnect opens with", () => {
    const refresh = vi.fn();
    const roster = createRosterSignals(refresh);
    roster.firstLoadSettled();
    roster.changed();
    // The stream dropped and reconnected: its opening signal is the catch-up.
    roster.changed();
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
