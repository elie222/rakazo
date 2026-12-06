import { describe, expect, it } from "vitest";
import { normalizeComputerLoadVisible } from "./computer-load-preference";

describe("normalizeComputerLoadVisible", () => {
  it("hides the load unless the saved value is on", () => {
    expect(normalizeComputerLoadVisible(null)).toBe(false);
    expect(normalizeComputerLoadVisible("off")).toBe(false);
    expect(normalizeComputerLoadVisible("junk")).toBe(false);
    expect(normalizeComputerLoadVisible("on")).toBe(true);
    expect(normalizeComputerLoadVisible(" ON ")).toBe(true);
  });
});
