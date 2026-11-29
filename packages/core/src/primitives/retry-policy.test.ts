import { describe, expect, it } from "vitest";
import {
  errorStatus,
  isRetryableError,
  MAX_RETRY_AFTER_MS,
  parseRetryAfter,
  RECONNECT_SPREAD_MS,
  reconnectDelayMs,
  retryDelayMs,
} from "./retry-policy.js";

const withStatus = (status: number) => Object.assign(new Error("failed"), { status });

describe("retry policy", () => {
  it("retries failures without a response", () => {
    expect(isRetryableError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isRetryableError(new Error("Request timed out"))).toBe(true);
    expect(isRetryableError(undefined)).toBe(true);
  });

  it("retries server errors, rate limits, and request timeouts", () => {
    for (const status of [503, 429, 408]) {
      expect(isRetryableError(withStatus(status))).toBe(true);
    }
  });

  it("stops on every other client error", () => {
    for (const status of [401, 404, 426]) {
      expect(isRetryableError(withStatus(status))).toBe(false);
    }
  });

  it("reads only integer statuses", () => {
    expect(errorStatus({ status: 404 })).toBe(404);
    expect(errorStatus({ status: "404" })).toBeUndefined();
    expect(errorStatus(null)).toBeUndefined();
  });

  it("parses Retry-After seconds and dates, bounded", () => {
    const now = Date.parse("2026-10-22T10:00:00Z");
    expect(parseRetryAfter("30", now)).toBe(30_000);
    expect(parseRetryAfter("Thu, 22 Oct 2026 10:00:05 GMT", now)).toBe(5_000);
    expect(parseRetryAfter("Thu, 22 Oct 2026 09:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("999999", now)).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfter("soon", now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });

  it("accepts all three RFC 9110 HTTP-date formats", () => {
    const now = Date.parse("2026-10-22T10:00:00Z");
    expect(parseRetryAfter("Thursday, 22-Oct-26 10:00:05 GMT", now)).toBe(5_000);
    expect(parseRetryAfter("Thu Oct 22 10:00:05 2026", now)).toBe(5_000);
    expect(parseRetryAfter("Fri Oct  2 10:00:05 2026", now)).toBe(0); // single-digit day, elapsed
    expect(parseRetryAfter("Thu, 29 Feb 2024 10:00:05 GMT", now)).toBe(0);
  });

  it("resolves an RFC 850 two-digit year to the candidate within 50 years", () => {
    const now = Date.UTC(2026, 10, 29);
    // 2070 is 44 years ahead, inside the window, and far enough out that only the cap stands.
    expect(parseRetryAfter("Wednesday, 01-Jan-70 00:00:00 GMT", now)).toBe(MAX_RETRY_AFTER_MS);
    // 2077 is more than 50 years ahead, so the digits stand for 1977, already past.
    expect(parseRetryAfter("Saturday, 01-Jan-77 00:00:00 GMT", now)).toBe(0);
    // Far behind instead, the candidate a century later stands (2095 + "10" -> 2110).
    expect(parseRetryAfter("Saturday, 01-Nov-10 00:00:00 GMT", Date.UTC(2095, 10, 29))).toBe(
      MAX_RETRY_AFTER_MS,
    );
  });

  it("resolves an RFC 850 year against the exact 50-year cutoff instant", () => {
    const now = Date.UTC(2026, 10, 29, 12, 0, 0);
    // One second inside the window: 2076 stands (2076-11-29 is a Sunday).
    expect(parseRetryAfter("Sunday, 29-Nov-76 11:59:59 GMT", now)).toBe(MAX_RETRY_AFTER_MS);
    // Exactly 50 years out is not more than 50 years, so 2076 still stands.
    expect(parseRetryAfter("Sunday, 29-Nov-76 12:00:00 GMT", now)).toBe(MAX_RETRY_AFTER_MS);
    // One second beyond the window, so the digits stand for 1976, already past.
    expect(parseRetryAfter("Monday, 29-Nov-76 12:00:01 GMT", now)).toBe(0);
  });

  it("treats a leap second at the end of the day as the next minute", () => {
    const now = Date.parse("2026-10-22T23:59:00Z");
    expect(parseRetryAfter("Thu, 22 Oct 2026 23:59:60 GMT", now)).toBe(60_000);
  });

  it("rejects values that are not delta-seconds or a real HTTP-date", () => {
    const now = Date.parse("2026-10-22T10:00:00Z");
    expect(parseRetryAfter("2039-01-01", now)).toBeUndefined();
    expect(parseRetryAfter("Thu, 32 Oct 2026 10:00:05 GMT", now)).toBeUndefined();
    expect(parseRetryAfter("Sun, 29 Feb 2026 10:00:05 GMT", now)).toBeUndefined();
    expect(parseRetryAfter("thu, 22 Oct 2026 10:00:05 GMT", now)).toBeUndefined();
    expect(parseRetryAfter("Thu, 22 Oct 2026 10:00:05 UTC", now)).toBeUndefined();
    // A weekday the date does not fall on, in any of the three shapes.
    expect(parseRetryAfter("Wed, 22 Oct 2026 10:00:05 GMT", now)).toBeUndefined();
    expect(parseRetryAfter("Wednesday, 22-Oct-26 10:00:06 GMT", now)).toBeUndefined();
    expect(parseRetryAfter("Thu Oct  2 10:00:05 2026", now)).toBeUndefined();
    // A leap second anywhere but 23:59 does not exist.
    expect(parseRetryAfter("Thu, 22 Oct 2026 10:00:60 GMT", now)).toBeUndefined();
  });

  it("waits at least the caller's backoff and at most the cap when the server asks", () => {
    const random = () => 0;
    expect(retryDelayMs({ status: 429, retryAfterMs: 10_000 }, 250, random)).toBe(10_000);
    expect(retryDelayMs({ status: 429, retryAfterMs: 0 }, 250, random)).toBe(250);
    expect(retryDelayMs({ status: 429, retryAfterMs: 10 * MAX_RETRY_AFTER_MS }, 250, random)).toBe(
      MAX_RETRY_AFTER_MS,
    );
  });

  it("jitters the backoff after a failure, between half and all of it", () => {
    expect(retryDelayMs(new Error("x"), 1_000, () => 0)).toBe(1_000);
    expect(retryDelayMs(new Error("x"), 1_000, () => 0.5)).toBe(750);
    expect(retryDelayMs(new Error("x"), 1_000, () => 1)).toBe(500);
  });

  it("keeps the caller's interval when nothing failed", () => {
    expect(retryDelayMs(undefined, 15_000, () => 0)).toBe(15_000);
  });

  it("spreads a stream reconnect across a few seconds, keeping the server's ask", () => {
    expect(reconnectDelayMs(undefined, () => 0)).toBe(0);
    expect(reconnectDelayMs(new Error("closed"), () => 0.5)).toBe(RECONNECT_SPREAD_MS / 2);
    expect(reconnectDelayMs(undefined, () => 1)).toBe(RECONNECT_SPREAD_MS);
    expect(reconnectDelayMs({ status: 503, retryAfterMs: 30_000 }, () => 1)).toBe(30_000);
  });
});
