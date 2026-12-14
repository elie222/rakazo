import { controlHeight as heights } from "@autobots/ui-tokens/layout";
import { describe, expect, it } from "vitest";
import { controlHeight, controlSquare } from "./control-size.js";

const SPACING_PX = 4;

describe("control sizes", () => {
  it("draw the shared control heights", () => {
    for (const [size, px] of Object.entries(heights)) {
      expect(controlHeight[size as keyof typeof heights]).toBe(`h-${px / SPACING_PX}`);
    }
    for (const [size, className] of Object.entries(controlSquare)) {
      expect(className).toBe(`size-${heights[size as keyof typeof heights] / SPACING_PX}`);
    }
  });
});
