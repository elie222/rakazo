/** A local calendar day as `YYYY-MM-DD`, the key every Recents view groups chats by. */
export type IsoDay = string;

function pad(value: number) {
  return String(value).padStart(2, "0");
}

/** The local day `at` falls on. */
export function isoDay(at: Date): IsoDay {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/**
 * Noon UTC on `day`. Day arithmetic and day labels (formatted with `timeZone: "UTC"`) use this
 * zone-free date, so neither daylight saving nor a date the local time zone skipped shifts a day.
 */
export function dayDate(day: IsoDay): Date {
  const [year = 1970, month = 1, date = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date, 12));
}

function civilDay(at: Date): IsoDay {
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
}

export function addDays(day: IsoDay, count: number): IsoDay {
  const at = dayDate(day);
  at.setUTCDate(at.getUTCDate() + count);
  return civilDay(at);
}

/** The first day of the month `count` months from `day`'s month. */
export function addMonths(day: IsoDay, count: number): IsoDay {
  const at = dayDate(day);
  return civilDay(new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + count, 1, 12)));
}

/** The first day of the week holding `day`, for a week starting on `weekStartsOn` (0 is Sunday). */
export function startOfWeek(day: IsoDay, weekStartsOn: number): IsoDay {
  const weekday = dayDate(day).getUTCDay();
  return addDays(day, -((weekday - weekStartsOn + 7) % 7));
}

export function weekDays(day: IsoDay, weekStartsOn: number): IsoDay[] {
  const start = startOfWeek(day, weekStartsOn);
  return Array.from({ length: 7 }, (_, index) => addDays(start, index));
}

export type MonthCell = { day: IsoDay; inMonth: boolean };

/** The weeks that cover `day`'s month, padded with the neighbouring months' days. */
export function monthGrid(day: IsoDay, weekStartsOn: number): MonthCell[][] {
  const first = addMonths(day, 0);
  const month = dayDate(first).getUTCMonth();
  const weeks: MonthCell[][] = [];
  let cursor = startOfWeek(first, weekStartsOn);
  while (weeks.length === 0 || dayDate(cursor).getUTCMonth() === month) {
    const week = Array.from({ length: 7 }, (_, index) => {
      const cell = addDays(cursor, index);
      return { day: cell, inMonth: dayDate(cell).getUTCMonth() === month };
    });
    weeks.push(week);
    cursor = addDays(cursor, 7);
  }
  return weeks;
}

/**
 * How dark a day is drawn, 0 (nothing) to 4, scaled to the busiest day in view so one heavy day
 * does not wash out the rest.
 */
export function activityStep(count: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0 || max <= 0) return 0;
  const step = Math.ceil((Math.min(count, max) / max) * 4);
  return Math.max(1, Math.min(4, step)) as 1 | 2 | 3 | 4;
}
