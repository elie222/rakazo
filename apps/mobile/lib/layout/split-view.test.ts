import { describe, expect, it, vi } from "vitest";

vi.mock("./fold-regions", () => ({ useFoldRegions: () => [] }));

vi.mock("react-native", () => ({
  I18nManager: { isRTL: false },
  useWindowDimensions: () => ({ width: 0, height: 0 }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

const {
  closesSplitPane,
  hidesInboxForComposer,
  hidesInboxInPortrait,
  inboxPaneWidth,
  inboxPaneWidthDuringDrag,
  splitsWindow,
} = await import("./split-view");

describe("split view", () => {
  it.each([
    "/thread",
    "/group-thread",
    "/bot-settings",
    "/group-settings",
    "/computer",
    "/artifacts",
    "/artifact",
    "/routine",
    "/routines",
    "/bot-profile",
  ])("closes %s when a heading selects a different or unknown space", (pathname) => {
    expect(closesSplitPane(pathname, "space-a", "space-b")).toBe(true);
    expect(closesSplitPane(pathname, null, "space-b")).toBe(true);
    expect(closesSplitPane(pathname, "space-a", "space-a")).toBe(false);
  });

  it("keeps the empty pane when a heading selects a space", () => {
    expect(closesSplitPane("/", null, "space-b")).toBe(false);
    expect(closesSplitPane("/", "space-a", "space-b")).toBe(false);
  });

  it("hides the chat list for the composer only on a portrait tablet or foldable", () => {
    expect(hidesInboxForComposer(669, 951, true, false)).toBe(true);
    expect(hidesInboxForComposer(820, 1180, true, false)).toBe(true);
    expect(hidesInboxForComposer(951, 669, true, false)).toBe(false);
    expect(hidesInboxForComposer(1180, 820, true, false)).toBe(false);
    expect(hidesInboxForComposer(669, 951, false, false)).toBe(false);
    expect(hidesInboxForComposer(412, 874, true, false)).toBe(false);
    expect(hidesInboxForComposer(669, 951, true, true)).toBe(false);
    expect(hidesInboxForComposer(669, 951, true, false, 0, true)).toBe(false);
  });

  it("hides the chat list after a portrait selection until the list is shown again", () => {
    expect(hidesInboxInPortrait(669, 951, false, 0, true, false, false, false)).toBe(true);
    expect(hidesInboxInPortrait(951, 669, false, 0, true, false, false, false)).toBe(false);
    expect(hidesInboxInPortrait(669, 951, false, 0, true, true, false, false)).toBe(false);
    expect(hidesInboxInPortrait(669, 951, false, 0, false, false, false, false)).toBe(false);
  });

  it("splits an unfolded foldable or a tablet, not a phone or a half-screen window", () => {
    expect(splitsWindow(412)).toBe(false);
    expect(splitsWindow(673)).toBe(true);
    expect(splitsWindow(750)).toBe(true);
    expect(splitsWindow(1280)).toBe(true);
  });

  it("defaults the chat list to a third of the window within its usual size", () => {
    expect(inboxPaneWidth(750)).toBe(300);
    expect(inboxPaneWidth(1000)).toBe(333);
    expect(inboxPaneWidth(1600)).toBe(380);
  });

  it("keeps a dragged width while leaving the chat readable", () => {
    expect(inboxPaneWidth(750, 320)).toBe(320);
    expect(inboxPaneWidth(750, 100)).toBe(240);
    expect(inboxPaneWidth(750, 600)).toBe(390);
  });

  it("gives the chat list its usual room beside a camera cutout on its edge", () => {
    expect(inboxPaneWidth(956, null, 62)).toBe(362);
    expect(inboxPaneWidth(956, 200, 62)).toBe(302);
    expect(splitsWindow(678, 84)).toBe(false);
    expect(splitsWindow(956, 62)).toBe(true);
  });

  it("moves the split divider with a physical drag in both layout directions", () => {
    expect(inboxPaneWidthDuringDrag(1_000, 300, -60, false)).toBe(240);
    expect(inboxPaneWidthDuringDrag(1_000, 300, 60, false)).toBe(360);
    expect(inboxPaneWidthDuringDrag(1_000, 300, -60, true)).toBe(360);
    expect(inboxPaneWidthDuringDrag(1_000, 300, 60, true)).toBe(240);
    expect(inboxPaneWidthDuringDrag(1_000, 300, 0, true)).toBe(300);
  });

  it.each([false, true])("clamps a drag at both bounds when RTL is %s", (rtl) => {
    const towardContent = rtl ? -1_000 : 1_000;
    expect(inboxPaneWidthDuringDrag(1_000, 300, towardContent, rtl)).toBe(640);
    expect(inboxPaneWidthDuringDrag(1_000, 300, -towardContent, rtl)).toBe(240);
    expect(inboxPaneWidthDuringDrag(600, 240, towardContent, rtl)).toBe(240);
    expect(inboxPaneWidthDuringDrag(600, 240, -towardContent, rtl)).toBe(240);
  });
});

it.each([
  [402, false],
  [466, false],
  [599, false],
  [600, true],
  [669, true],
  [951, true],
])("adapts a %i point window without sacrificing pane minimums", (width, split) => {
  expect(splitsWindow(width)).toBe(split);
  if (split) {
    expect(inboxPaneWidth(width)).toBeGreaterThanOrEqual(240);
    expect(width - inboxPaneWidth(width)).toBeGreaterThanOrEqual(360);
  }
});

it("places the panes on either side of a vertical fold and restores the saved width", async () => {
  const { splitPaneLayout } = await import("./split-view");
  const fold = { x: 465, y: 0, width: 21, height: 669 };
  expect(splitPaneLayout(951, 669, 320, [fold])).toEqual({
    inboxWidth: 465,
    gap: 21,
    folded: true,
  });
  expect(splitPaneLayout(951, 669, 320, [])).toEqual({ inboxWidth: 320, gap: 0, folded: false });
  expect(splitPaneLayout(669, 951, 280, [{ x: 0, y: 465, width: 669, height: 21 }])).toEqual({
    inboxWidth: 280,
    gap: 0,
    folded: false,
  });
  expect(splitPaneLayout(951, 669, 320, [{ ...fold, x: 100 }])).toEqual({
    inboxWidth: 320,
    gap: 0,
    folded: false,
  });
});

it("recognizes even a zero-width vertical division as a fixed divider", async () => {
  const { splitPaneLayout } = await import("./split-view");
  expect(splitPaneLayout(951, 669, 320, [{ x: 475, y: 0, width: 0, height: 669 }])).toEqual({
    inboxWidth: 475,
    gap: 0,
    folded: true,
  });
});
