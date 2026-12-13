import { localDateOfDay } from "@rakazo/core";
import { dayOfLocalDate } from "../native/calendar-day";

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const CLOCK_TIME = /^(\d{2}):(\d{2})$/;

/** Validates a `YYYY-MM-DD` string represents a real calendar day (rejects e.g. Feb 31). */
export function isValidCalendarDay(day: string): boolean {
  const match = ISO_DAY.exec(day.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  if (month < 1 || month > 12 || date < 1 || date > 31) return false;
  const local = localDateOfDay(day.trim());
  return (
    !Number.isNaN(local.getTime()) &&
    local.getFullYear() === year &&
    local.getMonth() === month - 1 &&
    local.getDate() === date
  );
}

/** Defaults a new event to the next whole local hour, advancing the day past 23:00. */
export function defaultEventSlot(now = new Date()): { day: string; time: string } {
  const next = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    now.getHours() + 1,
    0,
    0,
    0,
  );
  return {
    day: dayOfLocalDate(next),
    time: `${String(next.getHours()).padStart(2, "0")}:00`,
  };
}

/**
 * Validates a calendar day and local clock time (rejecting calendar overflow like Feb 31
 * and non-existent DST spring-forward times) and returns a local-time ISO timestamp.
 */
export function buildStartsAtIso(day: string, time: string, allDay: boolean): string | null {
  if (!isValidCalendarDay(day)) return null;
  const [year, month, date] = day.trim().split("-").map(Number) as [number, number, number];

  let hour = 0;
  let minute = 0;
  if (!allDay) {
    const timeMatch = CLOCK_TIME.exec(time.trim());
    if (!timeMatch) return null;
    hour = Number(timeMatch[1]);
    minute = Number(timeMatch[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  }

  const local = new Date(year, month - 1, date, hour, minute, 0, 0);
  if (
    Number.isNaN(local.getTime()) ||
    local.getFullYear() !== year ||
    local.getMonth() !== month - 1 ||
    local.getDate() !== date ||
    (!allDay && (local.getHours() !== hour || local.getMinutes() !== minute))
  ) {
    return null;
  }
  return local.toISOString();
}
