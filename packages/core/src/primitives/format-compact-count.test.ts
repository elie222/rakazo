import { expect, it } from "vitest";
import { formatCompactCount } from "./format-compact-count.js";

it("formats large counts with compact suffixes and keeps small counts whole", () => {
  expect(formatCompactCount(0, "en")).toBe("0");
  expect(formatCompactCount(850, "en")).toBe("850");
  expect(formatCompactCount(1_000, "en")).toBe("1K");
  expect(formatCompactCount(1_250, "en")).toBe("1.3K");
  expect(formatCompactCount(999_950, "en")).toBe("1M");
  expect(formatCompactCount(2_288_099, "en")).toBe("2.3M");
  expect(formatCompactCount(1_500_000_000, "en")).toBe("1.5B");
});

it("localizes decimal separators and ignores non-finite values", () => {
  expect(formatCompactCount(2_288_099, "fr")).toBe("2,3M");
  expect(formatCompactCount(Number.NaN, "en")).toBe("");
});

it("promotes values rounding to 1000 and normalizes negative zero", () => {
  expect(formatCompactCount(999.6, "en")).toBe("1K");
  expect(formatCompactCount(999.6)).toBe("1K");
  expect(formatCompactCount(-999.6, "en")).toBe("-1K");
  expect(formatCompactCount(-999.6)).toBe("-1K");
  expect(formatCompactCount(-0.1, "en")).toBe("0");
  expect(formatCompactCount(-0.1)).toBe("0");
});
