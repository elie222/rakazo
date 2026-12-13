import { expect, it } from "vitest";
import { localDateKey, parseFieldDate } from "./record-format";

it("pads years before 1000 so date inputs accept the key", () => {
  const date = new Date(2000, 5, 15);
  date.setFullYear(999);
  expect(localDateKey(date)).toBe("0999-06-15");
});

it("keeps two-digit years and rejects impossible days in date-only values", () => {
  expect(parseFieldDate("0050-03-01")?.getFullYear()).toBe(50);
  expect(parseFieldDate("2026-04-31")).toBeNull();
});
