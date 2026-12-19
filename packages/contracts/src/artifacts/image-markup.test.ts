import { expect, it } from "vitest";
import { finishedImageMark } from "./image-markup.js";

it("keeps a box dragged out both ways and drops a tap or a straight drag", () => {
  const box = (to: [number, number]) => ({
    kind: "box" as const,
    from: [0.2, 0.2] as [number, number],
    to,
  });
  expect(finishedImageMark(box([0.6, 0.7]))).not.toBeNull();
  expect(finishedImageMark(box([0.2, 0.2]))).toBeNull();
  expect(finishedImageMark(box([0.8, 0.2]))).toBeNull();
  expect(finishedImageMark(box([0.2, 0.8]))).toBeNull();
});
