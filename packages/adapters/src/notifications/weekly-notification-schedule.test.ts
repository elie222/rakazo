import { describe, expect, it } from "vitest";
import type { WeeklyTimeBlock } from "./weekly-notification-schedule.js";
import {
  isAllowedByNotificationSchedule,
  isValidWeeklyTimeBlock,
  resolveEffectiveNotificationSchedule,
} from "./weekly-notification-schedule.js";

const workHours: WeeklyTimeBlock[] = [1, 2, 4, 5].map((day) => ({
  weekday: day as WeeklyTimeBlock["weekday"],
  startMinutes: 9 * 60,
  endMinutes: 17 * 60,
}));

describe("resolveEffectiveNotificationSchedule", () => {
  it("inherits account -> space -> bot and lets explicit overrides replace the parent in full", () => {
    expect(
      resolveEffectiveNotificationSchedule({
        account: { mode: "custom", blocks: workHours },
        space: { mode: "inherit" },
        bot: { mode: "inherit" },
      }),
    ).toEqual({ source: "account", mode: "custom", blocks: workHours });

    const wednesday: WeeklyTimeBlock[] = [{ weekday: 3, startMinutes: 540, endMinutes: 720 }];
    expect(
      resolveEffectiveNotificationSchedule({
        account: { mode: "custom", blocks: workHours },
        space: { mode: "custom", blocks: [] },
        bot: { mode: "custom", blocks: wednesday },
      }),
    ).toEqual({ source: "bot", mode: "custom", blocks: wednesday });

    expect(
      resolveEffectiveNotificationSchedule({
        account: { mode: "custom", blocks: workHours },
        space: { mode: "inherit" },
        bot: { mode: "none" },
      }),
    ).toEqual({ source: "bot", mode: "none", blocks: [] });
  });
});

describe("isAllowedByNotificationSchedule", () => {
  it("uses half-open local intervals and treats empty custom plans as quiet all week", () => {
    const schedule = { mode: "custom" as const, blocks: workHours };
    // Tuesday 2026-12-29 16:59 UTC vs 17:00 UTC
    expect(isAllowedByNotificationSchedule(schedule, new Date("2026-12-29T16:59:00Z"), "UTC")).toBe(
      true,
    );
    expect(isAllowedByNotificationSchedule(schedule, new Date("2026-12-29T17:00:00Z"), "UTC")).toBe(
      false,
    );
    // Wednesday 2026-12-30 10:00 UTC is quiet
    expect(isAllowedByNotificationSchedule(schedule, new Date("2026-12-30T10:00:00Z"), "UTC")).toBe(
      false,
    );
    // Thursday 2026-12-31 09:00 UTC is allowed
    expect(isAllowedByNotificationSchedule(schedule, new Date("2026-12-31T09:00:00Z"), "UTC")).toBe(
      true,
    );
    // Empty custom plan stays quiet all week; mode "none" always allows.
    expect(
      isAllowedByNotificationSchedule(
        { mode: "custom", blocks: [] },
        new Date("2026-12-29T12:00:00Z"),
        "UTC",
      ),
    ).toBe(false);
    expect(
      isAllowedByNotificationSchedule(
        { mode: "none", blocks: [] },
        new Date("2026-12-30T03:00:00Z"),
        "UTC",
      ),
    ).toBe(true);
  });

  it("validates block boundaries", () => {
    expect(isValidWeeklyTimeBlock({ weekday: 1, startMinutes: 540, endMinutes: 1020 })).toBe(true);
    expect(isValidWeeklyTimeBlock({ weekday: 1, startMinutes: 600, endMinutes: 600 })).toBe(false);
    expect(isValidWeeklyTimeBlock({ weekday: 1, startMinutes: 0, endMinutes: 1441 })).toBe(false);
  });
});
