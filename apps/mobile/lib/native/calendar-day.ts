const pad = (value: number) => String(value).padStart(2, "0");

export function localDateOfDay(day: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  const local = new Date(1970, 0, 1);
  // setFullYear keeps years 0-99 as given; the Date constructor maps them to 1900-1999.
  local.setFullYear(year ?? 1970, (month ?? 1) - 1, date ?? 1);
  return local;
}

export function dayOfLocalDate(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function dayOfUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function formatCalendarDay(day: string, locale: string): string {
  return localDateOfDay(day).toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}
