import { describe, expect, it } from "vitest";
import {
  addDaysLocal,
  entryDayKeys,
  entryLastDay,
  localDateKey,
  monthGridDays,
  startOfDayLocal,
} from "./local-day.js";

describe("local calendar days", () => {
  it("writes a local date as YYYY-MM-DD", () => {
    expect(localDateKey(new Date(2026, 0, 2, 23, 30))).toBe("2026-01-02");
  });

  it("keeps early years when a month grid crosses from year 99 to 100", () => {
    const date = new Date("0099-12-31T12:00:00");
    expect(localDateKey(startOfDayLocal(date))).toBe("0099-12-31");
    const tomorrow = addDaysLocal(date, 1);
    expect(localDateKey(tomorrow)).toBe("0100-01-01");
    expect(monthGridDays(tomorrow).map(localDateKey)).toContain("0100-01-01");
    expect(monthGridDays(date).map(localDateKey)).toContain("0099-12-31");
  });

  it("treats an end at local midnight as the previous day", () => {
    const startsAt = new Date(2026, 5, 1, 9).toISOString();
    expect(localDateKey(entryLastDay(startsAt, new Date(2026, 5, 3).toISOString()))).toBe(
      "2026-06-02",
    );
    expect(
      localDateKey(entryLastDay(startsAt, new Date(2026, 5, 3, 0, 0, 0, 1).toISOString())),
    ).toBe("2026-06-03");
    expect(localDateKey(entryLastDay(startsAt, null))).toBe("2026-06-01");
    expect(localDateKey(entryLastDay(new Date(2026, 5, 5, 9).toISOString(), startsAt))).toBe(
      "2026-06-05",
    );
  });

  it("keeps days inside an inclusive window and drops an unreadable start", () => {
    const windowStart = new Date(2026, 5, 1);
    const windowEnd = addDaysLocal(windowStart, 30);
    const range = [windowStart, addDaysLocal(windowEnd, -1)];
    expect(entryDayKeys(new Date(2026, 5, 30, 10).toISOString(), null, range)).toEqual([
      "2026-06-30",
    ]);
    expect(entryDayKeys(new Date(2026, 6, 1, 10).toISOString(), null, range)).toEqual([]);
    expect(
      entryDayKeys(new Date(2026, 5, 1, 9).toISOString(), new Date(2026, 5, 6).toISOString(), [
        new Date(2026, 5, 2),
        new Date(2026, 5, 4),
      ]),
    ).toEqual(["2026-06-02", "2026-06-03", "2026-06-04"]);
    expect(entryDayKeys("not-a-date", null, range)).toEqual([]);
  });

  it("builds a six-week month grid that starts on Sunday", () => {
    const days = monthGridDays(new Date(2026, 5, 15));
    expect(days).toHaveLength(42);
    expect(days[0]!.getDay()).toBe(0);
    expect(days.some((day) => day.getMonth() === 5 && day.getDate() === 1)).toBe(true);
  });
});

it("pads years before 1000 so date inputs accept the key", () => {
  const date = new Date(2000, 5, 15);
  date.setFullYear(999);
  expect(localDateKey(date)).toBe("0999-06-15");
});
