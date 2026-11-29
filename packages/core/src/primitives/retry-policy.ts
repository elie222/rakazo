/** Longest a server's Retry-After may park a client loop. */
export const MAX_RETRY_AFTER_MS = 5 * 60_000;

/** The HTTP status a failed request carried, if it got a response at all. */
export function errorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error)) return undefined;
  const { status } = error;
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

/**
 * Whether asking again can succeed. A failure without a response (the network, a timeout, a
 * dropped stream) can, as can 5xx, 429, and 408. Any other status is the server's answer to this
 * request — signed out, forbidden, gone, or this build no longer supported — and repeating the
 * request only polls the server.
 */
export function isRetryableError(error: unknown): boolean {
  const status = errorStatus(error);
  if (status === undefined || status < 400) return true;
  return status >= 500 || status === 429 || status === 408;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// Indexed by getUTCDay() (Sunday is 0); HTTP-date weekday names are case sensitive.
const SHORT_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const RFC850_WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * The RFC 9110 §5.6.7 HTTP-date shapes Retry-After may carry instead of delta-seconds. Fixed
 * shapes keep parsing linear, and HTTP-date is case sensitive, so a permissive parser such as
 * `Date.parse` (which also accepts ISO strings like "2039-01-01") must not stand in for them.
 * Weekday and month names read through their arrays, which match exact spelling, case included.
 */
const IMF_FIXDATE = /^([A-Za-z]{3}), (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE = /^([A-Za-z]+), (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE = /^([A-Za-z]{3}) ([A-Za-z]{3}) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

/** UTC milliseconds of a validated HTTP-date, or undefined when the date cannot exist. */
function httpDateMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | undefined {
  // RFC 9110's time-of-day ends at 23:59:60, and a leap second only ends the day's last minute.
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 60 ||
    (second === 60 && (hour !== 23 || minute !== 59))
  )
    return undefined;
  const date = new Date(0);
  // setUTCFullYear keeps years 0-99 literal, where Date.UTC would remap them into 19xx.
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}

/**
 * RFC 850's two-digit year names two candidates a century apart; the one whose instant is no more
 * than 50 years ahead of receipt stands, per RFC 9110's rolling window (the fixed 19xx/20xx split
 * expires). The window compares exact instants, so a date a few days past the cutoff falls back a
 * century even when its year alone still reads "within 50 years".
 */
function rfc850Year(
  twoDigit: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  now: number,
): number {
  const nowDate = new Date(now);
  const cutoff = Date.UTC(
    nowDate.getUTCFullYear() + 50,
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
    nowDate.getUTCHours(),
    nowDate.getUTCMinutes(),
    nowDate.getUTCSeconds(),
    nowDate.getUTCMilliseconds(),
  );
  let year = Math.floor(nowDate.getUTCFullYear() / 100) * 100 + twoDigit;
  if (Date.UTC(year + 100, month - 1, day, hour, minute, second) <= cutoff) year += 100;
  else if (Date.UTC(year, month - 1, day, hour, minute, second) > cutoff) year -= 100;
  return year;
}

/** Whether the name is a weekday and the calendar day it claims really falls on it. */
function weekdayMatches(
  name: string,
  names: readonly string[],
  year: number,
  month: number,
  day: number,
): boolean {
  const weekday = names.indexOf(name);
  if (weekday < 0) return false;
  const date = new Date(0);
  // setUTCFullYear keeps years 0-99 literal, where Date.UTC would remap them into 19xx.
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCDay() === weekday;
}

function parseHttpDate(value: string, now: number): number | undefined {
  let match = IMF_FIXDATE.exec(value);
  if (match) {
    const year = Number(match[4]!);
    const month = MONTHS.indexOf(match[3]!) + 1;
    const day = Number(match[2]!);
    if (!weekdayMatches(match[1]!, SHORT_WEEKDAYS, year, month, day)) return undefined;
    return httpDateMs(year, month, day, Number(match[5]!), Number(match[6]!), Number(match[7]!));
  }
  match = RFC850_DATE.exec(value);
  if (match) {
    const month = MONTHS.indexOf(match[3]!) + 1;
    const day = Number(match[2]!);
    const hour = Number(match[5]!);
    const minute = Number(match[6]!);
    const second = Number(match[7]!);
    const year = rfc850Year(Number(match[4]!), month, day, hour, minute, second, now);
    if (!weekdayMatches(match[1]!, RFC850_WEEKDAYS, year, month, day)) return undefined;
    return httpDateMs(year, month, day, hour, minute, second);
  }
  match = ASCTIME_DATE.exec(value);
  if (match) {
    const year = Number(match[7]!);
    const month = MONTHS.indexOf(match[2]!) + 1;
    const day = Number(match[3]!.trim());
    if (!weekdayMatches(match[1]!, SHORT_WEEKDAYS, year, month, day)) return undefined;
    return httpDateMs(year, month, day, Number(match[4]!), Number(match[5]!), Number(match[6]!));
  }
  return undefined;
}

/** Retry-After as delta-seconds or an RFC 9110 HTTP-date, in milliseconds from `now`. */
export function parseRetryAfter(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const ms = /^\d+$/.test(trimmed)
    ? Number(trimmed) * 1000
    : (parseHttpDate(trimmed, now) ?? NaN) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS) : undefined;
}

/** Between half of `ms` and all of it, so clients that failed together retry apart. */
export function jitterMs(ms: number, random: () => number = Math.random): number {
  return Math.round(ms - (random() * ms) / 2);
}

/**
 * Wait the server asked for (an error's `retryAfterMs`), otherwise the caller's backoff, jittered
 * after a failure. Without a failure the caller's own interval stands.
 */
export function retryDelayMs(
  error: unknown,
  backoffMs: number,
  random: () => number = Math.random,
): number {
  const asked =
    typeof error === "object" && error !== null && "retryAfterMs" in error
      ? error.retryAfterMs
      : undefined;
  if (typeof asked === "number" && Number.isFinite(asked) && asked >= 0) {
    return Math.min(Math.max(asked, backoffMs), MAX_RETRY_AFTER_MS);
  }
  return error === undefined ? backoffMs : jitterMs(backoffMs, random);
}

/** Longest a client waits to reopen a live stream that ended after it was open. */
export const RECONNECT_SPREAD_MS = 5_000;

/**
 * Wait before reopening a live stream that ended after it was open. A deploy ends every client's
 * stream at once, so each picks its own moment within a few seconds instead of all returning
 * together. A wait the server asked for still stands.
 */
export function reconnectDelayMs(error: unknown, random: () => number = Math.random): number {
  return Math.max(retryDelayMs(error, 0), Math.round(random() * RECONNECT_SPREAD_MS));
}
