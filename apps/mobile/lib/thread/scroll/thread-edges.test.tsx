import { createElement } from "react";
import { Platform } from "react-native";
import { ScrollViewMarker } from "react-native-screens/experimental";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadScrollSurface } from "../../../components/thread/thread-scroll-surface";
import {
  threadColumnPadding,
  threadEdgeOptions,
  threadHeaderClearance,
  threadHeaderFloats,
  threadHeaderSidePadding,
  threadScrollEdgeEffects,
} from "./thread-edges";

vi.mock("react-native", () => ({ Platform: { OS: "ios", Version: 26 } }));
vi.mock("react-native-screens/experimental", () => ({ ScrollViewMarker: () => null }));

afterEach(() => {
  Platform.OS = "ios";
  (Platform as { Version: number | string }).Version = 26;
});

describe("thread scroll edges", () => {
  it("hides all four edges while keeping the iOS 26 header transparent", () => {
    expect(threadEdgeOptions()).toEqual({
      headerTransparent: true,
      headerStyle: { backgroundColor: "transparent" },
      headerShadowVisible: false,
      scrollEdgeEffects: { top: "hidden", bottom: "hidden", left: "hidden", right: "hidden" },
    });
    const child = createElement("scroll-view");
    const surface = ThreadScrollSurface({ children: child });
    expect(surface.type).toBe(ScrollViewMarker);
    expect(surface.props).toEqual({
      style: { flex: 1 },
      scrollEdgeEffects: threadScrollEdgeEffects,
      children: child,
    });
  });

  it.each(["18.5", 25, 26, "26.1"])("floats the header on iOS %s", (version) => {
    (Platform as { Version: number | string }).Version = version;
    expect(threadHeaderFloats()).toBe(true);
    expect(threadEdgeOptions()).toEqual({
      headerTransparent: true,
      headerStyle: { backgroundColor: "transparent" },
      headerShadowVisible: false,
      scrollEdgeEffects: threadScrollEdgeEffects,
    });
    const child = createElement("scroll-view");
    if (Number.parseFloat(String(version)) < 26) {
      expect(ThreadScrollSurface({ children: child })).toBe(child);
    }
  });

  it("preserves the Android tree and header", () => {
    Platform.OS = "android";
    const child = createElement("scroll-view");
    expect(ThreadScrollSurface({ children: child })).toBe(child);
    expect(threadHeaderFloats()).toBe(false);
    expect(threadEdgeOptions()).toEqual({
      headerTransparent: false,
      scrollEdgeEffects: threadScrollEdgeEffects,
    });
  });
});

it.each([64, 96, 116, 120])(
  "rests content and jump targets below the pills at header height %s",
  (height) => {
    const clearance = threadHeaderClearance(height);
    const pillBottom = height - 10;
    expect(clearance.padding - pillBottom).toBe(14);
    expect(clearance.minHeight).toBe(clearance.padding);
    expect(clearance.anchor).toBe(clearance.padding + 20);
    // The first date has a 12pt margin and about 4pt of font leading.
    expect(clearance.padding + 16 - pillBottom).toBe(30);
  },
);

it("preserves Android clearance without a floating header", () => {
  expect(threadHeaderClearance(0)).toEqual({ padding: 8, anchor: 24, minHeight: 0 });
});

it("pads the chat column inside the screen, including a cutout and a wide gutter", () => {
  expect(threadColumnPadding({ left: 0, right: 0 }, false)).toEqual({
    paddingStart: 20,
    paddingEnd: 20,
  });
  expect(threadColumnPadding({ left: 40, right: 8 }, false)).toEqual({
    paddingStart: 60,
    paddingEnd: 28,
  });
});

it("keeps a physical cutout on its own side when the layout is right to left", () => {
  // In RTL, start is the right edge and end (where the jump button sits) is the left edge.
  expect(threadColumnPadding({ left: 40, right: 8 }, true)).toEqual({
    paddingStart: 28,
    paddingEnd: 60,
  });
});

describe("threadHeaderSidePadding", () => {
  it("pads the physical rail side by one column gutter on iOS side-rail displays", () => {
    expect(threadHeaderSidePadding({ top: 0, left: 0, right: 84 }, { rtl: false })).toEqual({
      paddingEnd: 20,
    });
    expect(threadHeaderSidePadding({ top: 0, left: 0, right: 84 }, { rtl: true })).toEqual({
      paddingStart: 20,
    });
    expect(threadHeaderSidePadding({ top: 0, left: 84, right: 0 }, { rtl: false })).toEqual({
      paddingStart: 20,
    });
    expect(threadHeaderSidePadding({ top: 0, left: 84, right: 0 }, { rtl: true })).toEqual({
      paddingEnd: 20,
    });
  });

  it("leaves regular portrait, landscape, tablet, Android, and inbox-side rails unpadded", () => {
    expect(threadHeaderSidePadding({ top: 62, left: 0, right: 0 })).toEqual({});
    expect(threadHeaderSidePadding({ top: 0, left: 62, right: 62 })).toEqual({});
    expect(threadHeaderSidePadding({ top: 24, left: 0, right: 0 })).toEqual({});
    expect(
      threadHeaderSidePadding({ top: 0, left: 0, right: 84 }, { platform: "android" }),
    ).toEqual({});
    expect(
      threadHeaderSidePadding({ top: 0, left: 84, right: 0 }, { besideInbox: true, rtl: false }),
    ).toEqual({});
    expect(
      threadHeaderSidePadding({ top: 0, left: 0, right: 84 }, { besideInbox: true, rtl: false }),
    ).toEqual({ paddingEnd: 20 });
  });
});
