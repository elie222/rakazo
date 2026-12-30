import { describe, expect, it } from "vitest";
import { resolveChatEdgeSwipe } from "./edge-swipe.js";

const screenWidth = 390;

describe("resolveChatEdgeSwipe", () => {
  it("opens bot list on a start-edge swipe inward and bot settings on an end-edge swipe inward", () => {
    expect(resolveChatEdgeSwipe({ startX: 28, dx: 80, dy: 10, screenWidth })).toBe("open_bot_list");
    expect(resolveChatEdgeSwipe({ startX: 360, dx: -80, dy: 12, screenWidth })).toBe(
      "open_bot_settings",
    );
  });

  it("ignores gestures inside horizontal scroll views, OS edge inset, or mid-screen", () => {
    expect(
      resolveChatEdgeSwipe({
        startX: 28,
        dx: 80,
        dy: 0,
        screenWidth,
        insideHorizontalScroll: true,
      }),
    ).toBe("none");
    expect(resolveChatEdgeSwipe({ startX: 8, dx: 80, dy: 0, screenWidth })).toBe("none");
    expect(resolveChatEdgeSwipe({ startX: 180, dx: 80, dy: 0, screenWidth })).toBe("none");
  });

  it("ignores short or mostly vertical swipes and outward swipes", () => {
    expect(resolveChatEdgeSwipe({ startX: 28, dx: 30, dy: 0, screenWidth })).toBe("none");
    expect(resolveChatEdgeSwipe({ startX: 28, dx: 70, dy: 60, screenWidth })).toBe("none");
    expect(resolveChatEdgeSwipe({ startX: 28, dx: -80, dy: 0, screenWidth })).toBe("none");
  });

  it("mirrors start/end edges and directions in RTL", () => {
    expect(resolveChatEdgeSwipe({ startX: 360, dx: -80, dy: 0, screenWidth, isRtl: true })).toBe(
      "open_bot_list",
    );
    expect(resolveChatEdgeSwipe({ startX: 28, dx: 80, dy: 0, screenWidth, isRtl: true })).toBe(
      "open_bot_settings",
    );
  });
});
