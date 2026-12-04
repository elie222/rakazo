import { describe, expect, it } from "vitest";
import { groupAvatarLayout } from "./group-avatar-layout.js";

describe("groupAvatarLayout", () => {
  const slots = (count: number) =>
    groupAvatarLayout(Array.from({ length: count }, (_, index) => index));

  it("places two on a diagonal and three in a triangle", () => {
    expect(slots(2)).toEqual({
      scale: 0.65,
      shown: [
        { member: 0, slot: { x: "start", y: "start" } },
        { member: 1, slot: { x: "end", y: "end" } },
      ],
      more: 0,
    });
    expect(slots(3).shown.map((entry) => entry.slot)).toEqual([
      { x: "center", y: "start" },
      { x: "start", y: "end" },
      { x: "end", y: "end" },
    ]);
  });

  it("shows the first two past three and counts the rest", () => {
    const layout = slots(5);
    expect(layout.shown.map((entry) => entry.member)).toEqual([0, 1]);
    expect(layout.more).toBe(3);
  });
});
