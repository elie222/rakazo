import { expect, it } from "vitest";
import { contentTop, notchShape } from "./shape.js";

const notch = { kind: "notch", notch: { width: 185, height: 32 } } as const;

it("hangs a compact shape as tall as the notch, wider than it on each side", () => {
  expect(notchShape(notch, "compact")).toMatchObject({ width: 345, height: 32 });
});

it("falls back to a pill without a notch, and opens wider for the list than the alert", () => {
  expect(notchShape({ kind: "windows" }, "compact")).toMatchObject({ width: 240, height: 30 });
  expect(notchShape(notch, "list").width).toBeGreaterThan(notchShape(notch, "alert").width);
});

it("starts the open content under a physical notch", () => {
  expect(contentTop(notch)).toBeGreaterThanOrEqual(32);
  expect(contentTop({ kind: "plain" })).toBeLessThan(32);
});
