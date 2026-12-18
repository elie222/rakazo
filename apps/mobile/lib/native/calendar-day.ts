import { localDateOfDay } from "@rakazo/core";

const pad = (value: number) => String(value).padStart(2, "0");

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
