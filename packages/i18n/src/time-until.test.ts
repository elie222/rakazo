import { i18n } from "@lingui/core";
import { beforeAll, expect, it } from "vitest";
import { formatTimeUntil } from "./time-until.js";

const now = Date.parse("2026-11-10T12:00:00Z");
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();

beforeAll(() => {
  i18n.activate("en");
});

it("says how long until a reset in the two largest units", () => {
  expect(formatTimeUntil(at(25), now)).toBe("25m");
  expect(formatTimeUntil(at(150), now)).toBe("2h 30m");
  expect(formatTimeUntil(at(3 * 1440 + 240), now)).toBe("3d 4h");
});

it("is empty for an unknown time and never counts below a minute", () => {
  expect(formatTimeUntil(null, now)).toBe("");
  expect(formatTimeUntil(at(-5), now)).toBe("1m");
});
