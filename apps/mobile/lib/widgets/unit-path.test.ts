import { describe, expect, it } from "vitest";
import { absolutePath, ellipsePath, unitPath } from "./unit-path";

const draw = (d: string, viewBox = "0 0 10 10") => {
  const commands = absolutePath(d);
  return commands && unitPath(commands, viewBox);
};

describe("absolutePath", () => {
  it("makes relative commands absolute and spells out shorthand", () => {
    expect(draw("m1 1 h4 v2 l-1 1 z")).toBe("M 0.1 0.1 L 0.5 0.1 L 0.5 0.3 L 0.4 0.4 Z");
    // Pairs after a move are lines, relative after a relative move.
    expect(draw("M1 1 2 2 m1 0 1 1")).toBe("M 0.1 0.1 L 0.2 0.2 M 0.3 0.2 L 0.4 0.3");
  });

  it("reflects the previous control point for smooth curves", () => {
    expect(draw("M0 0 C1 0 2 1 2 2 S3 4 4 4")).toBe(
      "M 0 0 C 0.1 0 0.2 0.1 0.2 0.2 C 0.2 0.3 0.3 0.4 0.4 0.4",
    );
    expect(draw("M0 0 Q1 1 2 0 T4 0")).toBe("M 0 0 Q 0.1 0.1 0.2 0 Q 0.3 -0.1 0.4 0");
    // With no curve before it, the control point is the current point.
    expect(draw("M1 1 S2 2 3 3")).toBe("M 0.1 0.1 C 0.1 0.1 0.2 0.2 0.3 0.3");
  });

  it("refuses what SwiftUI's path would draw wrong", () => {
    expect(absolutePath("M0 0 A5 5 0 0 1 10 10")).toBeNull();
    expect(absolutePath("L1 1")).toBeNull();
    expect(absolutePath("M0 0 L1")).toBeNull();
    expect(absolutePath("")).toBeNull();
  });
});

describe("unitPath", () => {
  it("maps the view box onto the unit square, after the offset and tilt", () => {
    const commands = absolutePath("M-50 -50 L50 50")!;
    expect(unitPath(commands, "-50 -50 100 100")).toBe("M 0 0 L 1 1");
    expect(unitPath(commands, "-50 -50 100 100", { offsetY: 10 })).toBe("M 0 0.1 L 1 1.1");
    // A quarter turn about the origin, as SVG's rotate(90).
    expect(unitPath(absolutePath("M10 0")!, "-50 -50 100 100", { tilt: 90 })).toBe("M 0.5 0.6");
  });

  it("draws an ellipse through its four extremes", () => {
    const path = unitPath(ellipsePath(5, 5, 2, 1), "0 0 10 10");
    for (const point of ["0.7 0.5", "0.5 0.6", "0.3 0.5", "0.5 0.4"]) expect(path).toContain(point);
  });
});
