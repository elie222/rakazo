import { CronDate } from "croner";

/** A localized month and day, with the year when it differs in the viewer's time zone. */
export function formatShortHistoryDate(date: Date, now: Date, locale: string): string {
  return date.toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}

const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/** The fields of an ISO date or datetime, or null when it is malformed or names an impossible time. */
function readIsoWall(
  value: string,
): { text: string; fields: Date; ms: number; offset?: string } | null {
  const text = value.trim();
  const wall = ISO_DATE_TIME.exec(text);
  if (!wall) return null;
  const [year, month, day, hour, minute, second] = wall
    .slice(1, 7)
    .map((part) => (part === undefined ? 0 : Number(part)));
  const ms = wall[7] ? Math.floor(Number(`0.${wall[7]}`) * 1000) : 0;
  const fields = new Date(0);
  fields.setUTCFullYear(year ?? 0, (month ?? 1) - 1, day ?? 1);
  fields.setUTCHours(hour ?? 0, minute ?? 0, second ?? 0);
  if (
    fields.getUTCFullYear() !== year ||
    fields.getUTCMonth() !== (month ?? 1) - 1 ||
    fields.getUTCDate() !== day ||
    fields.getUTCHours() !== hour ||
    fields.getUTCMinutes() !== minute ||
    fields.getUTCSeconds() !== second
  ) {
    return null;
  }
  return { text, fields, ms, offset: wall[8] };
}

function offsetInstant(text: string, offset: string): Date | null {
  // Date only parses an offset with minutes; ISO 8601 also allows hours alone (+05).
  const instant = new Date(/^[+-]\d{2}$/.test(offset) ? `${text}:00` : text);
  return Number.isFinite(instant.getTime()) ? instant : null;
}

/**
 * An ISO date or datetime as an instant. One with an offset (or Z) is taken as written; a date
 * or wall-clock time without one is read in `timezone`, so "2026-11-02T10:00" is 10:00 there.
 * A time skipped by a daylight-saving change moves forward by the gap. Null when invalid.
 */
export function zonedDateTime(value: string, timezone = "UTC"): Date | null {
  const wall = readIsoWall(value);
  if (!wall) return null;
  if (wall.offset) return offsetInstant(wall.text, wall.offset);
  const local = new CronDate(new Date(), validTimezoneOrUtc(timezone));
  local.year = wall.fields.getUTCFullYear();
  local.month = wall.fields.getUTCMonth();
  local.day = wall.fields.getUTCDate();
  local.hour = wall.fields.getUTCHours();
  local.minute = wall.fields.getUTCMinutes();
  local.second = wall.fields.getUTCSeconds();
  local.ms = 0;
  // Keep any fraction so a time just after an occurrence does not include it.
  return new Date(local.getDate().getTime() + wall.ms);
}

/**
 * The calendar day (YYYY-MM-DD) an ISO date or datetime falls on in this device's time zone: a
 * date or a time without an offset is read as written. Null when the value is not a real one.
 */
export function localDayOfIso(value: string): string | null {
  const wall = readIsoWall(value);
  if (!wall) return null;
  if (!wall.offset) return wall.text.slice(0, 10);
  const instant = offsetInstant(wall.text, wall.offset);
  if (!instant) return null;
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${String(instant.getFullYear()).padStart(4, "0")}-${pad(instant.getMonth() + 1)}-${pad(instant.getDate())}`;
}

/** A YYYY-MM-DD day as a local Date at its start. */
export function localDateOfDay(day: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  const local = new Date(1970, 0, 1);
  // setFullYear keeps years 0-99 as given; the Date constructor maps them to 1900-1999.
  local.setFullYear(year ?? 1970, (month ?? 1) - 1, date ?? 1);
  return local;
}

/**
 * A stored date value as the local Date of the day it names: ISO values as localDayOfIso reads
 * them, other text as Date does. Null when it names no real date.
 */
export function parseLocalDate(value: string): Date | null {
  const day = localDayOfIso(value);
  if (day) return localDateOfDay(day);
  // A well-formed ISO value localDayOfIso rejected names an impossible day Date would roll over.
  if (ISO_DATE_TIME.test(value.trim())) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function zonedEndDateTime(value: string, timezone = "UTC"): Date | null {
  const text = value.trim();
  return zonedDateTime(ISO_DATE.test(text) ? `${text}T23:59:59.999` : text, timezone);
}

export function isEndOfZonedDay(instant: Date, timezone = "UTC"): boolean {
  return wallClock(instant, timezone).endsWith("T23:59:59");
}

/** The local date and time of `instant` in `timezone`, as zonedDateTime reads it back. */
export function wallClock(instant: Date, timezone = "UTC"): string {
  const local = new CronDate(instant, validTimezoneOrUtc(timezone));
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${local.year}-${pad(local.month + 1)}-${pad(local.day)}T${pad(local.hour)}:${pad(local.minute)}:${pad(local.second)}`;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

function zoneOffset(instant: number, zone: string): number {
  const local = new CronDate(new Date(instant), zone);
  // CronDate stores months zero-based, like Date.
  const wall = Date.UTC(
    local.year,
    local.month,
    local.day,
    local.hour,
    local.minute,
    local.second,
    local.ms,
  );
  return wall - instant;
}

/** `instant` as `timezone` reads it, with the offset it applies then: "2026-12-15T11:00:00-06:00". */
export function offsetDateTime(instant: Date, timezone: string): string {
  const zone = validTimezoneOrUtc(timezone);
  const minutes = Math.round(zoneOffset(instant.getTime(), zone) / 60_000);
  const size = Math.abs(minutes);
  const pad = (value: number) => String(value).padStart(2, "0");
  const fraction = instant.getUTCMilliseconds() ? instant.toISOString().slice(19, 23) : "";
  return `${wallClock(instant, zone)}${fraction}${minutes < 0 ? "-" : "+"}${pad(Math.floor(size / 60))}:${pad(size % 60)}`;
}

/** The zone's wall-clock reading of `instant`, as the UTC timestamp that shows the same fields. */
export function wallTime(instant: number, zone: string): number {
  return instant + zoneOffset(instant, zone);
}

/**
 * The instant `zone` shows a wall-clock reading (as wallTime returns it). A reading that clocks
 * going back repeat is its first occurrence; one that clocks going forward skip is the end of
 * the gap, so a schedule in the gap runs once, as soon as the clocks have moved.
 */
export function instantOfWallTime(wall: number, zone: string): number {
  // A day either side is beyond any clock change that could affect this reading.
  const before = wall - zoneOffset(wall - DAY_MS, zone);
  const after = wall - zoneOffset(wall + DAY_MS, zone);
  let earlier = Math.min(before, after);
  let later = Math.max(before, after);
  if (wallTime(earlier, zone) === wall) return earlier;
  if (wallTime(later, zone) === wall) return later;
  const offsetBeforeGap = zoneOffset(earlier, zone);
  while (later - earlier > 1) {
    const middle = Math.floor((earlier + later) / 2);
    if (zoneOffset(middle, zone) === offsetBeforeGap) earlier = middle;
    else later = middle;
  }
  return later;
}

export function validTimezoneOrUtc(timezone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
    return timezone;
  } catch {
    return "UTC";
  }
}

/** A clip's length or position as minutes and seconds, "1:05". */
export function playbackTime(seconds: number): string {
  const total = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
