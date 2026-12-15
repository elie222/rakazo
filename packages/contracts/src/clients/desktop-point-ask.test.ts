import { describe, expect, it } from "vitest";
import { isPointAccelerator } from "./desktop-point-ask.js";

describe("isPointAccelerator", () => {
  it("takes a key with at least one modifier other than Shift", () => {
    for (const value of ["Control+Alt+Space", "Alt+Space", "Shift+Control+K", "Command+F5"])
      expect(isPointAccelerator(value)).toBe(true);
  });

  it("refuses bare keys, Shift alone, repeats and unknown keys", () => {
    for (const value of ["A", "Shift+A", "Control+Control+A", "Control+Esc", "Control+", 7])
      expect(isPointAccelerator(value)).toBe(false);
  });
});
