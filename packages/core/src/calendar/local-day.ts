/** Local midnight of the calendar day `date` falls on. */
export function startOfDayLocal(date: Date): Date {
  return addDaysLocal(date, 0);
}

export function addDaysLocal(date: Date, days: number): Date {
  // The numeric Date constructor maps years 0 through 99 into the 1900s.
  const local = new Date(1970, 0, 1);
  local.setFullYear(date.getFullYear(), date.getMonth(), date.getDate() + days);
  return local;
}

/** `YYYY-MM-DD` in the local time zone. */
export function localDateKey(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Six weeks starting on Sunday, covering the month `anchor` falls in. */
export function monthGridDays(anchor: Date): Date[] {
  const first = addDaysLocal(anchor, 1 - anchor.getDate());
  const start = addDaysLocal(first, -first.getDay());
  return Array.from({ length: 42 }, (_, index) => addDaysLocal(start, index));
}

/** The last day an entry covers. An end at midnight is exclusive: the entry ended the day before. */
export function entryLastDay(startsAt: string, endsAt: string | null): Date {
  const startDay = startOfDayLocal(new Date(startsAt));
  if (!endsAt) return startDay;
  const endDate = new Date(endsAt);
  const endDay = startOfDayLocal(endDate);
  const lastDay = endDate.getTime() === endDay.getTime() ? addDaysLocal(endDay, -1) : endDay;
  return lastDay.getTime() > startDay.getTime() ? lastDay : startDay;
}

/**
 * Local days an entry covers inside `rangeDays`, inclusive of the first and last
 * dates in that list. An empty list covers nothing.
 */
export function entryDayKeys(
  startsAt: string,
  endsAt: string | null,
  rangeDays: readonly Date[],
): string[] {
  if (rangeDays.length === 0) return [];
  const startDate = new Date(startsAt);
  if (Number.isNaN(startDate.getTime())) return [];
  const startDay = startOfDayLocal(startDate);
  const lastDay = entryLastDay(startsAt, endsAt);

  const rangeStart = startOfDayLocal(rangeDays[0]!);
  const rangeEnd = startOfDayLocal(rangeDays[rangeDays.length - 1]!);
  const from = startDay.getTime() < rangeStart.getTime() ? rangeStart : startDay;
  const to = lastDay.getTime() > rangeEnd.getTime() ? rangeEnd : lastDay;
  if (from.getTime() > to.getTime()) return [];

  const keys: string[] = [];
  for (let day = from; day.getTime() <= to.getTime(); day = addDaysLocal(day, 1)) {
    keys.push(localDateKey(day));
  }
  return keys;
}
