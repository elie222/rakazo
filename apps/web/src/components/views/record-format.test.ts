import { expect, it, vi } from "vitest";
import { localDateKey, parseFieldDate } from "./record-format";

it("pads years before 1000 so date inputs accept the key", () => {
  const date = new Date(2000, 5, 15);
  date.setFullYear(999);
  expect(localDateKey(date)).toBe("0999-06-15");
});

it("keeps two-digit years and rejects impossible days in date-only values", () => {
  expect(parseFieldDate("0050-03-01")?.getFullYear()).toBe(50);
  expect(parseFieldDate("2026-04-31")).toBeNull();
  expect(parseFieldDate("2026-02-31T12:00:00.000Z")).toBeNull();
});

it("reads a date-time with an hour-only offset as the viewer's day", () => {
  vi.stubEnv("TZ", "Asia/Tokyo");
  const date = parseFieldDate("2026-12-01T20:00:00+00");
  expect(date && localDateKey(date)).toBe("2026-12-02");
  vi.unstubAllEnvs();
});
