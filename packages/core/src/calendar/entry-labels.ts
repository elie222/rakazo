import type { CalendarEntry } from "@rakazo/contracts";
import { entryLastDay, startOfDayLocal } from "./local-day.js";

type EntryTimes = Pick<CalendarEntry, "startsAt" | "endsAt" | "allDay">;

const TIME = { hour: "numeric", minute: "2-digit" } as const;
const SHORT_DATE = { month: "short", day: "numeric" } as const;
const FULL_DATE = { weekday: "short", ...SHORT_DATE, year: "numeric" } as const;

function coversSeveralDays({ startsAt, endsAt }: EntryTimes): boolean {
  return entryLastDay(startsAt, endsAt) > startOfDayLocal(new Date(startsAt));
}

function formatSpan(
  start: string,
  end: string | Date | null,
  locale: string,
  options: Intl.DateTimeFormatOptions,
): string {
  const formatter = new Intl.DateTimeFormat(locale, options);
  const format = (value: string | Date) => formatter.format(new Date(value));
  if (!end) return format(start);
  if (!options.day || options.weekday) return `${format(start)} - ${format(end)}`;
  // A list row is narrow. No-break spaces let its short dates wrap only between the two ends.
  return [start, end].map((value) => format(value).replaceAll(" ", "\u00a0")).join(" - ");
}

/** An entry's time in a day's list. Names the days too when it covers more than one. */
export function formatEntryTime(entry: EntryTimes, allDayLabel: string, locale: string): string {
  if (entry.allDay) return allDayLabel;
  const options = coversSeveralDays(entry) ? { ...SHORT_DATE, ...TIME } : TIME;
  return formatSpan(entry.startsAt, entry.endsAt, locale, options);
}

/** When an entry takes place, for its details: its days, then its time unless they share a label. */
export function formatEntryDetails(
  entry: EntryTimes,
  allDayLabel: string,
  locale: string,
): string[] {
  const several = coversSeveralDays(entry);
  if (several && !entry.allDay) {
    return [formatSpan(entry.startsAt, entry.endsAt, locale, { ...FULL_DATE, ...TIME })];
  }
  const lastDay = several ? entryLastDay(entry.startsAt, entry.endsAt) : null;
  return [
    formatSpan(entry.startsAt, lastDay, locale, FULL_DATE),
    formatEntryTime(entry, allDayLabel, locale),
  ];
}
