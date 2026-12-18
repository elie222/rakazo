import { expect, it } from "vitest";
import { futureTimeUntilParts, timeUntilParts } from "./format-time-until.js";

const now = Date.parse("2026-11-10T12:00:00Z");
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();

it("picks one unit for the wait until a reset", () => {
  expect(timeUntilParts(at(25), now)).toEqual({ value: 25, unit: "minute" });
  expect(timeUntilParts(at(60), now)).toEqual({ value: 1, unit: "hour" });
  expect(timeUntilParts(at(150), now)).toEqual({ value: 2, unit: "hour" });
  expect(timeUntilParts(at(6 * 1440 + 14 * 60), now)).toEqual({ value: 6, unit: "day" });
});

it("is null for an unknown time and never counts below a minute", () => {
  expect(timeUntilParts(null, now)).toBeNull();
  expect(timeUntilParts(at(-5), now)).toEqual({ value: 1, unit: "minute" });
});

it("drops elapsed or invalid reset times in futureTimeUntilParts", () => {
  expect(futureTimeUntilParts(at(25), now)).toEqual({ value: 25, unit: "minute" });
  expect(futureTimeUntilParts(at(-5), now)).toBeNull();
  expect(futureTimeUntilParts(null, now)).toBeNull();
});
