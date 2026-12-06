import { describe, expect, it } from "vitest";
import { evaluateInvertedUnreadVisibility, findUnreadItemIndex } from "./unread-pill-visibility";

describe("findUnreadItemIndex", () => {
  it("finds both standalone messages and messages inside a voice chat card", () => {
    const items = [
      { kind: "message" as const, message: { id: "m3" } },
      {
        kind: "voiceChat" as const,
        messages: [{ id: "m1" }, { id: "m2" }],
      },
      { kind: "message" as const, message: { id: "m0" } },
    ];
    expect(findUnreadItemIndex(items, "m3")).toBe(0);
    expect(findUnreadItemIndex(items, "m2")).toBe(1);
    expect(findUnreadItemIndex(items, "m0")).toBe(2);
    expect(findUnreadItemIndex(items, "missing")).toBe(-1);
  });
});

describe("evaluateInvertedUnreadVisibility", () => {
  it("reports a single tall unread message (> 1 viewport) as above until its visual top enters view", () => {
    // Inverted FlatList: viewport 800, header inset 100 -> visibleTopY = offset + 700.
    // Message at index 0 sits from y=100 to y=1300 (1200pt tall).
    const layouts = new Map([["m1", { y: 100, height: 1200 }]]);
    expect(
      evaluateInvertedUnreadVisibility({
        targetItemIndex: 0,
        itemKeys: ["m1"],
        layouts,
        offset: 0,
        viewportHeight: 800,
        topInset: 100,
      }),
    ).toBe("above");

    // Scrolling up 500pt gives visibleTopY = 1200, still below visual top (1300).
    expect(
      evaluateInvertedUnreadVisibility({
        targetItemIndex: 0,
        itemKeys: ["m1"],
        layouts,
        offset: 500,
        viewportHeight: 800,
        topInset: 100,
      }),
    ).toBe("above");

    // Scrolling up 600pt brings visual top (1300) right under the header clearance (1300).
    expect(
      evaluateInvertedUnreadVisibility({
        targetItemIndex: 0,
        itemKeys: ["m1"],
        layouts,
        offset: 600,
        viewportHeight: 800,
        topInset: 100,
      }),
    ).toBe("visible");

    // Subpixel rounding delta (0.5pt above visibleTopY) still counts as visible.
    expect(
      evaluateInvertedUnreadVisibility({
        targetItemIndex: 0,
        itemKeys: ["m1"],
        layouts,
        offset: 599.5,
        viewportHeight: 800,
        topInset: 100,
      }),
    ).toBe("visible");
  });

  it("marks a short unread message already inside the viewport as visible immediately", () => {
    const layouts = new Map([["m1", { y: 100, height: 120 }]]);
    expect(
      evaluateInvertedUnreadVisibility({
        targetItemIndex: 0,
        itemKeys: ["m1"],
        layouts,
        offset: 0,
        viewportHeight: 800,
        topInset: 100,
      }),
    ).toBe("visible");
  });

  it("reports an unrendered older target as above once newer cells overflow the viewport, without flashing on short chats", () => {
    const keys = ["m5", "m4", "m3", "m2", "m1"];
    // Only m5 laid out so far and fits inside visibleTopY (700) -> wait before deciding.
    expect(
      evaluateInvertedUnreadVisibility({
        targetItemIndex: 4,
        itemKeys: keys,
        layouts: new Map([["m5", { y: 100, height: 120 }]]),
        offset: 0,
        viewportHeight: 800,
        topInset: 100,
      }),
    ).toBe("unknown");

    // Newer cells already exceed visibleTopY (700), so unrendered m1 is definitely off-screen above.
    expect(
      evaluateInvertedUnreadVisibility({
        targetItemIndex: 4,
        itemKeys: keys,
        layouts: new Map([
          ["m5", { y: 100, height: 350 }],
          ["m4", { y: 460, height: 350 }],
        ]),
        offset: 0,
        viewportHeight: 800,
        topInset: 100,
      }),
    ).toBe("above");
  });
});
