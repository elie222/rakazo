import { describe, expect, it } from "vitest";
import {
  ROUTINE_SCHEDULE_DELAY_COOLDOWN_MS,
  ROUTINE_SCHEDULE_DELAY_GRACE_MS,
  routineScheduleDelayAlerts,
  routineScheduleDelayed,
} from "./routine-dispatch.js";

describe("routine schedule delay", () => {
  const now = Date.parse("2026-10-26T09:00:00Z");

  it("reports a due dispatch only after the startup grace period", () => {
    expect(routineScheduleDelayed({ active: true, nextRunAt: now - 300_000 }, now)).toBe(false);
    expect(routineScheduleDelayed({ active: true, nextRunAt: now - 300_001 }, now)).toBe(true);
  });

  it("does not label paused, event-only, future, or backed-off schedules as delayed", () => {
    for (const routine of [
      { active: false, nextRunAt: now - 600_000 },
      { active: true, nextRunAt: null },
      { active: true, nextRunAt: now + 1 },
      { active: true, nextRunAt: now + 86_400_000 },
      { active: true, nextRunAt: Number.NaN },
    ]) {
      expect(routineScheduleDelayed(routine, now)).toBe(false);
    }
  });

  it("compares instants rather than local calendar times across a DST change", () => {
    const scheduled = Date.parse("2026-11-01T01:55:00-04:00");
    const afterFallback = Date.parse("2026-11-01T01:05:00-05:00");
    expect(routineScheduleDelayed({ active: true, nextRunAt: scheduled }, afterFallback)).toBe(
      true,
    );
    expect(routineScheduleDelayed({ active: true, nextRunAt: now }, Number.NaN)).toBe(false);
  });
});

describe("routineScheduleDelayAlerts", () => {
  const base = Date.parse("2026-10-26T09:00:00Z");

  it("notifies once per delay episode and resets after recovery", () => {
    const scheduled = base - ROUTINE_SCHEDULE_DELAY_GRACE_MS - 1_000;
    const routines = [{ id: "r1", name: "Daily digest", active: true, nextRunAt: scheduled }];

    const first = routineScheduleDelayAlerts(routines, new Map(), { now: base });
    expect(first.alerts).toHaveLength(1);
    expect(first.alerts[0]?.episodeKey).toBe(`r1:${scheduled}`);
    expect(first.alerts[0]?.delayedByMs).toBe(ROUTINE_SCHEDULE_DELAY_GRACE_MS + 1_000);

    // Same overdue episode does not re-alert.
    const repeat = routineScheduleDelayAlerts(routines, first.nextState, { now: base + 60_000 });
    expect(repeat.alerts).toHaveLength(0);
    expect(repeat.nextState.get("r1")).toEqual(first.nextState.get("r1"));

    // Recovery clears state.
    const recovered = routineScheduleDelayAlerts(
      [{ id: "r1", name: "Daily digest", active: true, nextRunAt: base + 600_000 }],
      repeat.nextState,
      { now: base + 120_000 },
    );
    expect(recovered.alerts).toHaveLength(0);
    expect(recovered.nextState.size).toBe(0);

    // A later independent delay episode notifies again.
    const nextScheduled = base + 600_000;
    const nextNow = nextScheduled + ROUTINE_SCHEDULE_DELAY_GRACE_MS + 5_000;
    const second = routineScheduleDelayAlerts(
      [{ id: "r1", name: "Daily digest", active: true, nextRunAt: nextScheduled }],
      recovered.nextState,
      { now: nextNow },
    );
    expect(second.alerts).toHaveLength(1);
    expect(second.alerts[0]?.episodeKey).toBe(`r1:${nextScheduled}`);
  });

  it("suppresses consecutive episodes within the cooldown window and skips paused routines", () => {
    const firstScheduled = base - ROUTINE_SCHEDULE_DELAY_GRACE_MS - 1_000;
    const first = routineScheduleDelayAlerts(
      [
        { id: "r1", name: "Digest", active: true, nextRunAt: firstScheduled },
        { id: "r2", name: "Paused", active: false, nextRunAt: firstScheduled },
      ],
      new Map(),
      { now: base },
    );
    expect(first.alerts.map((a) => a.routineId)).toEqual(["r1"]);

    // New nextRunAt within cooldown does not alert yet.
    const secondScheduled = base + 10_000;
    const withinCooldown = base + ROUTINE_SCHEDULE_DELAY_COOLDOWN_MS - 1_000;
    const suppressed = routineScheduleDelayAlerts(
      [{ id: "r1", name: "Digest", active: true, nextRunAt: secondScheduled }],
      first.nextState,
      { now: withinCooldown },
    );
    expect(suppressed.alerts).toHaveLength(0);

    // After cooldown elapses, the new episode alerts.
    const afterCooldown = base + ROUTINE_SCHEDULE_DELAY_COOLDOWN_MS + 1_000;
    const notified = routineScheduleDelayAlerts(
      [{ id: "r1", name: "Digest", active: true, nextRunAt: secondScheduled }],
      suppressed.nextState,
      { now: afterCooldown },
    );
    expect(notified.alerts).toHaveLength(1);
    expect(notified.alerts[0]?.episodeKey).toBe(`r1:${secondScheduled}`);
  });
});
