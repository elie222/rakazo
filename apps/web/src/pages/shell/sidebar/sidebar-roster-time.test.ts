import { i18n } from "@lingui/core";
import { expect, it } from "vitest";
import { formatRosterTime } from "./sidebar-roster";

// Local-time dates so the assertions hold in every timezone.
const now = new Date(2026, 11, 1, 9, 0); // Tuesday 1 Dec 2026, 09:00
const locale = i18n.locale || "en";
const monthDay = (d: Date) => d.toLocaleDateString(locale, { month: "short", day: "numeric" });
const weekday = (d: Date) => d.toLocaleDateString(locale, { weekday: "short" });

it("shows the month and day for a chat from the same weekday a week earlier", () => {
  // Tuesday 23:00 the previous week is 6.4 elapsed days ago but 7 calendar days back.
  const lastWeekTuesday = new Date(2026, 10, 24, 23, 0);
  expect(formatRosterTime(lastWeekTuesday.toISOString(), now)).toBe(monthDay(lastWeekTuesday));
});

it("shows the weekday for a chat six calendar days back", () => {
  const previousWednesday = new Date(2026, 10, 25, 10, 0);
  expect(formatRosterTime(previousWednesday.toISOString(), now)).toBe(weekday(previousWednesday));
});

it("shows the clock time for today and Yesterday for the day before", () => {
  const today = new Date(2026, 11, 1, 7, 15);
  expect(formatRosterTime(today.toISOString(), now)).toBe(
    today.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }),
  );
  const yesterday = new Date(2026, 10, 30, 22, 0);
  expect(formatRosterTime(yesterday.toISOString(), now)).toBe("Yesterday");
});

it("shows the year for a chat from an earlier year", () => {
  // Without the year, 3 Dec 2025 would read like a day later this month.
  const lastYear = new Date(2025, 11, 3, 10, 0);
  expect(formatRosterTime(lastYear.toISOString(), now)).toBe(
    lastYear.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" }),
  );
});
