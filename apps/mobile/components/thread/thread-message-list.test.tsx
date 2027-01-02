// @vitest-environment ctrl-dom

import type { LegendListRef } from "@legendapp/list/react-native";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { ScrollViewProps } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { threadColumnPadding } from "../../lib/thread/scroll/thread-edges";
import type { ThreadListScroll } from "../../lib/thread/scroll/thread-list-scroll";
import { useThreadListScroll } from "../../lib/thread/scroll/thread-list-scroll";
import { latestThreadRowKey } from "../../lib/thread/scroll/thread-scroll";
import type { ThreadHistory } from "../../lib/thread/thread-history";
import { ThreadMessageList } from "./thread-message-list";

const native = vi.hoisted(() => ({
  os: "ios",
  legend: null as Record<string, unknown> | null,
  scroll: null as Record<string, unknown> | null,
  scrollMounts: 0,
}));

vi.mock("@legendapp/list/react-native", async () => {
  const { createElement } = await import("react");
  return {
    LegendList: (props: Record<string, unknown>) => {
      native.legend = props;
      return createElement("div", { "data-list": "legend" });
    },
  };
});

vi.mock("react-native", async () => {
  const { createElement, useEffect } = await import("react");
  return {
    ActivityIndicator: () => null,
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

vi.mock("@rakazo/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/core")>()),
  threadWindowMessages: (messages: unknown[]) => messages,
}));

vi.mock("./archived-reply-bots", () => ({
  ArchivedReplyBotsProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardController: {} }));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => false }));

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
  native.legend = null;
  native.scroll = null;
  native.scrollMounts = 0;
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  container.remove();
});

it("pads message content and configures non-inverted LegendList on the screen edge", async () => {
  const root = createRoot(container);
  const loadEarlier = createElement("div", { "data-control": "earlier" });
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({ bottomInset: 24, loadEarlierControl: loadEarlier }),
      ),
    ),
  );
  const frame = flatten(native.legend?.style);
  const content = flatten(native.legend?.contentContainerStyle);
  expect(frame).toEqual({ flex: 1 });
  expect(content).toMatchObject({
    paddingStart: 60,
    paddingEnd: 28,
    paddingTop: 80,
    paddingBottom: 40,
  });
  expect(native.legend?.inverted).toBeUndefined();
  expect(native.legend?.alignItemsAtEnd).toBe(true);
  expect(native.legend?.initialScrollAtEnd).toBe(true);
  expect(native.legend?.maintainVisibleContentPosition).toBe(true);
  expect(native.legend?.maintainScrollAtEnd).toEqual({
    animated: false,
    on: { dataChange: true, itemLayout: true, layout: true },
  });
  expect(native.legend?.ListHeaderComponent).toBe(loadEarlier);
  expect(native.legend?.ListFooterComponent).toBeDefined();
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

it("keeps natural side padding on Android without an inverted mirror swap", async () => {
  native.os = "android";
  const root = createRoot(container);
  await act(async () => root.render(createElement(ThreadMessageList, listProps())));
  const live = flatten(native.legend?.contentContainerStyle);
  expect(live).toMatchObject({ paddingStart: 60, paddingEnd: 28 });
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

it.each([false, true])(
  "leaves a reader at the top after an iOS status bar tap (own send followed: %s)",
  async (ownSend) => {
    vi.useFakeTimers();
    const history = {
      snap: { threadId: "thread-1" },
      expandedHistoryThread: { current: null },
      pinnedAroundRef: { current: null },
      jumpScrollTarget: { current: null },
      jumpAnchor: { current: { release: () => undefined } },
      joinPinnedAfterLayout: { current: null },
      loadingOlderContent: { current: false },
    } as unknown as ThreadHistory;
    let live!: ThreadListScroll;
    function LiveList({ messageId }: { messageId: string }) {
      live = useThreadListScroll({
        history,
        threadKey: "thread-1",
        anchor: 0,
        visibleBottomInset: 0,
        latestRowKey: latestThreadRowKey(messageId),
      });
      return createElement(ThreadMessageList, listProps({ scroll: live }));
    }
    const list = () => native.legend as unknown as ScrollViewProps;
    const atTop = {
      nativeEvent: {
        contentOffset: { x: 0, y: 0 },
        contentSize: { width: 400, height: 1800 },
        layoutMeasurement: { width: 400, height: 600 },
      },
    } as never;
    const scrollToEnd = vi.fn();
    const root = createRoot(container);
    await act(async () => root.render(createElement(LiveList, { messageId: "m1" })));
    live.list.current = { scrollToEnd } as unknown as LegendListRef;
    await act(async () => {
      list().onLayout?.({ nativeEvent: { layout: { height: 600 } } } as never);
      list().onContentSizeChange?.(400, 1800);
    });
    if (ownSend) await act(async () => live.follow(live.behavior.current.onOwnSend()));
    scrollToEnd.mockClear();

    await act(async () => {
      // iOS scrolls without a drag, then reports that it reached the top.
      list().onScroll?.(atTop);
      list().onScrollToTop?.(atTop);
      vi.runAllTimers();
    });
    await act(async () => root.render(createElement(LiveList, { messageId: "m2" })));
    await act(async () => list().onContentSizeChange?.(400, 1900));

    expect(scrollToEnd).not.toHaveBeenCalled();
    expect(live.state).toEqual({ detached: true, unread: true });
    await act(async () => root.unmount());
  },
);

it("keeps a used row mounted in its chat, not one a scroll dragged over", async () => {
  type Touch = (event: { nativeEvent: { pageX: number; pageY: number } }) => void;
  type Row = ReactElement<{
    onTouchStart?: Touch;
    onTouchEnd?: Touch;
    onFocusCapture?: () => void;
    onClickCapture?: () => void;
  }>;
  const liveItems = ["tapped", "scrolled", "focused", "clicked"].map((id) => ({
    kind: "message",
    message: { id, role: "bot" },
  })) as unknown as ListProps["liveItems"];
  const root = createRoot(container);
  const renderItem = () => createElement("div");
  const show = (threadKey: string) =>
    act(async () =>
      root.render(
        createElement(ThreadMessageList, listProps({ threadKey, liveItems, renderItem })),
      ),
    );
  const renderRow = (index: number) => {
    const render = native.legend?.renderItem as (info: unknown) => Row;
    return render({ item: liveItems[index], index });
  };
  const touch = (index: number, endY: number) =>
    act(async () => {
      const row = renderRow(index);
      row.props.onTouchStart?.({ nativeEvent: { pageX: 40, pageY: 300 } });
      row.props.onTouchEnd?.({ nativeEvent: { pageX: 40, pageY: endY } });
    });

  await show("thread-1");
  await touch(0, 303);
  await touch(1, 180);
  await act(async () => renderRow(2).props.onFocusCapture?.());
  await act(async () => renderRow(3).props.onClickCapture?.());
  expect(native.legend?.alwaysRender).toEqual({ keys: ["tapped", "focused", "clicked"] });

  await show("thread-2");
  expect(native.legend?.alwaysRender).toEqual({ keys: [] });
  await act(async () => root.unmount());
});
