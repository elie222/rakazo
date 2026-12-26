import { describe, expect, it } from "vitest";
import { placeholderNeedsFullWidth, spaceBetween } from "./use-composer-layout";

describe("composer controls spacing", () => {
  const attach = { left: 12, right: 44 };
  const actions = { left: 300, right: 340 };

  it("measures the free width between the controls in either reading direction", () => {
    expect(spaceBetween(attach, actions)).toBe(256);
    expect(spaceBetween({ left: 346, right: 378 }, { left: 12, right: 52 })).toBe(294);
  });
});

describe("composer placeholder line", () => {
  it("keeps the placeholder beside the controls when it fits", () => {
    expect(placeholderNeedsFullWidth(172, 172)).toBe(false);
  });

  it("takes the full-width row when the placeholder would wrap", () => {
    expect(placeholderNeedsFullWidth(173, 172)).toBe(true);
  });

  it("stays one line when no placeholder width was measured", () => {
    expect(placeholderNeedsFullWidth(0, 0)).toBe(false);
  });
});
