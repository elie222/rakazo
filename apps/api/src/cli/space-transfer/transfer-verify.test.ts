import { expect, it } from "vitest";
import { formatCounts } from "./transfer-verify.js";

it("treats missing Object.prototype keys as 0 in formatCounts", () => {
  const fromMissing = formatCounts({ toString: 2 }, {});
  expect(fromMissing).toContain("toString        0            2  MISMATCH");
  expect(fromMissing).not.toContain("function");

  const destMissing = formatCounts({}, { toString: 2 });
  expect(destMissing).toContain("toString        2            0  MISMATCH");
  expect(destMissing).not.toContain("function");
});
