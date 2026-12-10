import { describe, expect, it, vi } from "vitest";
import { activityStep, addDays, addMonths, monthGrid, startOfWeek, weekDays } from "./calendar.js";

describe("monthGrid", () => {
  it("pads November 2026 to whole Monday-first weeks", () => {
    const weeks = monthGrid("2026-11-23", 1);
    expect(weeks).toHaveLength(6);
    expect(weeks[0]?.[0]).toEqual({ day: "2026-10-26", inMonth: false });
    expect(weeks[0]?.[6]).toEqual({ day: "2026-11-01", inMonth: true });
    expect(weeks[5]?.[0]).toEqual({ day: "2026-11-30", inMonth: true });
    expect(weeks[5]?.[6]).toEqual({ day: "2026-12-06", inMonth: false });
  });

  it("follows a Sunday-first locale and a leap February", () => {
    const weeks = monthGrid("2028-02-10", 0);
    expect(weeks[0]?.[0]?.day).toBe("2028-01-30");
    expect(weeks.flat().filter((cell) => cell.inMonth)).toHaveLength(29);
  });
});

describe("day arithmetic", () => {
  it("crosses month, year and daylight-saving edges by calendar day", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-29", -1)).toBe("2026-03-28");
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-01");
    expect(addMonths("2026-01-15", -1)).toBe("2025-12-01");
  });

  it("lists the week around a day from the locale's first weekday", () => {
    expect(weekDays("2026-11-25", 1)).toEqual([
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
      "2026-11-28",
      "2026-11-29",
    ]);
    expect(weekDays("2026-11-25", 0)[0]).toBe("2026-11-22");
  });

  it("keeps a date the local time zone skipped", () => {
    // Samoa moved across the date line and had no December 30, 2011.
    vi.stubEnv("TZ", "Pacific/Apia");
    expect(addDays("2011-12-31", -1)).toBe("2011-12-30");
    expect(addDays("2011-12-29", 1)).toBe("2011-12-30");
    expect(startOfWeek("2011-12-31", 1)).toBe("2011-12-26");
    expect(weekDays("2011-12-28", 1)).toEqual([
      "2011-12-26",
      "2011-12-27",
      "2011-12-28",
      "2011-12-29",
      "2011-12-30",
      "2011-12-31",
      "2012-01-01",
    ]);
    const december = monthGrid("2011-12-10", 1).flat();
    expect(new Set(december.map((cell) => cell.day)).size).toBe(december.length);
  });
});

describe("activityStep", () => {
  it("scales to the busiest day in view", () => {
    expect(activityStep(0, 4)).toBe(0);
    expect(activityStep(1, 4)).toBe(1);
    expect(activityStep(4, 4)).toBe(4);
    expect(activityStep(1, 12)).toBe(1);
    expect(activityStep(12, 12)).toBe(4);
  });
});
