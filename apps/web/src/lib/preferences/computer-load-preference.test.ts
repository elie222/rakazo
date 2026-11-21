import { describe, expect, it } from "vitest";
import { normalizeComputerLoadVisible } from "./computer-load-preference";

describe("normalizeComputerLoadVisible", () => {
  it("shows the load unless the saved value is off", () => {
    expect(normalizeComputerLoadVisible(null)).toBe(true);
    expect(normalizeComputerLoadVisible("on")).toBe(true);
    expect(normalizeComputerLoadVisible("junk")).toBe(true);
    expect(normalizeComputerLoadVisible("off")).toBe(false);
    expect(normalizeComputerLoadVisible(" OFF ")).toBe(false);
  });
});
