// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { threadColumnPadding } from "../../lib/thread/scroll/thread-edges";
import type { ThreadListScroll } from "../../lib/thread/scroll/thread-list-scroll";
import { ThreadMessageList } from "./thread-message-list";

const native = vi.hoisted(() => ({
  os: "ios",
  flat: null as Record<string, unknown> | null,
  scroll: null as Record<string, unknown> | null,
  scrollMounts: 0,
}));

vi.mock("react-native", async () => {
  const { createElement, useEffect } = await import("react");
  return {
    ActivityIndicator: () => null,
    FlatList: (props: Record<string, unknown>) => {
      native.flat = props;
      return createElement("div", { "data-list": "flat" });
    },
    Platform: {
      get OS() {
        return native.os;
      },
    },
    ScrollView: (props: Record<string, unknown> & { children?: ReactNode }) => {
      native.scroll = props;
      useEffect(() => {
        native.scrollMounts += 1;
      }, []);
      return createElement("div", { "data-list": "scroll" }, props.children);
    },
    StyleSheet: { create: <T,>(styles: T) => styles },
    View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  };
});

vi.mock("@rakazo/core", () => ({
  threadWindowMessages: (messages: unknown[]) => messages,
}));

vi.mock("./thread-scroll-surface", () => ({
  ThreadScrollSurface: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("./thread-list-controls", () => ({
  JumpToLatestButton: ({ insetEnd }: { insetEnd: number }) =>
    createElement("div", { "data-inset-end": String(insetEnd) }),
}));

vi.mock("../../lib/appearance/appearance", () => ({
  mobileTokens: () => ({ mutedForeground: "muted" }),
}));

type ListProps = ComponentProps<typeof ThreadMessageList>;

function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return (style as Record<string, unknown>) ?? {};
}

function scroll(
  overrides: {
    showPinnedPage?: boolean;
    detached?: boolean;
    jumpTarget?: string | null;
    pinnedTarget?: ThreadListScroll["pinnedTarget"];
  } = {},
) {
  return {
    helperViewport: { current: null },
    pinnedList: { current: null },
    list: { current: null },
    showPinnedPage: overrides.showPinnedPage ?? false,
    pinnedTarget: overrides.pinnedTarget ?? null,
    pinnedNewerCursor: null,
    behavior: { current: { onLayout: () => undefined, jumpToLatest: () => undefined } },
    state: { detached: overrides.detached ?? false, unread: false },
    jumpTarget: overrides.jumpTarget ?? null,
    performScroll: () => undefined,
    follow: () => undefined,
    liveListHandlers: {},
  } as unknown as ThreadListScroll;
}

function listProps(
  overrides: Partial<ListProps> & { showPinnedPage?: boolean; detached?: boolean } = {},
): ListProps {
  const { showPinnedPage, detached, ...rest } = overrides;
  return {
    scroll: scroll({ showPinnedPage, detached }),
    pinnedListHandlers: {} as ListProps["pinnedListHandlers"],
    threadKey: "thread-1",
    headerClearance: { padding: 80, minHeight: 80 },
    bottomInset: 0,
    columnPadding: threadColumnPadding({ left: 40, right: 8 }, false),
    visibleMessages: [],
    liveItems: [],
    renderItem: () => null,
    renderMessageRow: () => createElement("div"),
    loadEarlierControl: null,
    failedSendBubbles: null,
    errorNotice: null,
    workingFooter: null,
    loadingNewer: false,
    showLatest: () => undefined,
    ...rest,
  };
}

let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.os = "ios";
  native.flat = null;
  native.scroll = null;
  native.scrollMounts = 0;
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  container.remove();
});

it("pads message content and leaves the live list frame on the screen edge", async () => {
  const root = createRoot(container);
  await act(async () => root.render(createElement(ThreadMessageList, listProps())));
  const frame = flatten(native.flat?.style);
  const content = flatten(native.flat?.contentContainerStyle);
  expect(frame).toEqual({ flex: 1 });
  expect(content).toMatchObject({ paddingStart: 60, paddingEnd: 28, paddingBottom: 80 });
  await act(async () => root.unmount());
});

it("pads a pinned page the same way and keeps the jump button on the column edge", async () => {
  const root = createRoot(container);
  await act(async () =>
    root.render(createElement(ThreadMessageList, listProps({ showPinnedPage: true }))),
  );
  const frame = flatten(native.scroll?.style);
  const content = flatten(native.scroll?.contentContainerStyle);
  expect(frame).toEqual({ flex: 1 });
  expect(content).toMatchObject({ paddingStart: 60, paddingEnd: 28, paddingTop: 80 });
  expect(container.querySelector("[data-inset-end]")?.getAttribute("data-inset-end")).toBe("28");
  await act(async () => root.unmount());
});

it("swaps the live list's side padding for Android's mirrored inverted list only", async () => {
  native.os = "android";
  const root = createRoot(container);
  await act(async () => root.render(createElement(ThreadMessageList, listProps())));
  const live = flatten(native.flat?.contentContainerStyle);
  expect(live).toMatchObject({ paddingStart: 28, paddingEnd: 60 });
  await act(async () =>
    root.render(createElement(ThreadMessageList, listProps({ showPinnedPage: true }))),
  );
  const pinned = flatten(native.scroll?.contentContainerStyle);
  expect(pinned).toMatchObject({ paddingStart: 60, paddingEnd: 28 });
  await act(async () => root.unmount());
});

it("remounts the pinned list when re-jumping to the same message after dragging away", async () => {
  const root = createRoot(container);
  const pinned1 = {
    botId: "bot-1",
    messageId: "msg-1",
    threadId: "t-1",
    newerCursor: null,
    jumpId: 1,
  };
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          scroll: scroll({ showPinnedPage: true, jumpTarget: "msg-1", pinnedTarget: pinned1 }),
        }),
      ),
    ),
  );
  expect(native.scrollMounts).toBe(1);

  // Dragging away clears jumpTarget while keeping the same pinned occurrence mounted.
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          scroll: scroll({ showPinnedPage: true, jumpTarget: null, pinnedTarget: pinned1 }),
        }),
      ),
    ),
  );
  expect(native.scrollMounts).toBe(1);

  // Re-jumping to the same message gets a new jumpId so the row lays out and scrolls back.
  const pinned2 = { ...pinned1, jumpId: 2 };
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          scroll: scroll({ showPinnedPage: true, jumpTarget: "msg-1", pinnedTarget: pinned2 }),
        }),
      ),
    ),
  );
  expect(native.scrollMounts).toBe(2);
  await act(async () => root.unmount());
});

it("renders the unread jump pill slot and forwards stable viewability callbacks to the live list", async () => {
  const root = createRoot(container);
  const onViewableItemsChanged = vi.fn();
  const viewabilityConfig = { itemVisiblePercentThreshold: 1 };
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          unreadJumpPill: createElement("div", { "data-unread-pill": "shown" }),
          viewabilityConfig,
          onViewableItemsChanged,
        }),
      ),
    ),
  );
  expect(container.querySelector('[data-unread-pill="shown"]')).not.toBeNull();
  expect(native.flat?.viewabilityConfig).toBe(viewabilityConfig);
  const stableCallback = native.flat?.onViewableItemsChanged as NonNullable<
    ListProps["onViewableItemsChanged"]
  >;
  const update = { viewableItems: [] };
  stableCallback(update);
  expect(onViewableItemsChanged).toHaveBeenCalledWith(update);

  const nextCallback = vi.fn();
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          unreadJumpPill: null,
          viewabilityConfig: { itemVisiblePercentThreshold: 50 },
          onViewableItemsChanged: nextCallback,
        }),
      ),
    ),
  );
  expect(container.querySelector('[data-unread-pill="shown"]')).toBeNull();
  expect(native.flat?.viewabilityConfig).toBe(viewabilityConfig);
  expect(native.flat?.onViewableItemsChanged).toBe(stableCallback);
  stableCallback(update);
  expect(onViewableItemsChanged).toHaveBeenCalledTimes(1);
  expect(nextCallback).toHaveBeenCalledWith(update);
  await act(async () => root.unmount());
});

it("forwards pinned ScrollView layout and scroll viewport bounds to onPinnedViewportChange", async () => {
  const root = createRoot(container);
  const onPinnedViewportChange = vi.fn();
  await act(async () =>
    root.render(
      createElement(ThreadMessageList, listProps({ showPinnedPage: true, onPinnedViewportChange })),
    ),
  );
  const onLayout = native.scroll?.onLayout as (event: {
    nativeEvent: { layout: { height: number } };
  }) => void;
  const onScroll = native.scroll?.onScroll as (event: {
    nativeEvent: { contentOffset: { y: number }; layoutMeasurement?: { height: number } };
  }) => void;

  onLayout({ nativeEvent: { layout: { height: 500 } } });
  onScroll({
    nativeEvent: { contentOffset: { y: 120 }, layoutMeasurement: { height: 500 } },
  });
  onScroll({
    nativeEvent: { contentOffset: { y: 40 }, layoutMeasurement: { height: 0 } },
  });

  expect(onPinnedViewportChange.mock.calls).toEqual([
    [0, 500],
    [120, 500],
    [40, 500],
  ]);
  await act(async () => root.unmount());
});
