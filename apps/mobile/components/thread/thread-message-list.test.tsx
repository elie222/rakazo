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
}));

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const flattenStyle = (style: unknown): Record<string, unknown> =>
    Array.isArray(style)
      ? Object.assign({}, ...style.map(flattenStyle))
      : ((style as Record<string, unknown>) ?? {});
  return {
    ActivityIndicator: () => createElement("span", { role: "progressbar" }),
    FlatList: (props: Record<string, unknown>) => {
      native.flat = props;
      return createElement("div", { "data-list": "flat" });
    },
    Platform: {
      get OS() {
        return native.os;
      },
    },
    PlatformColor: (name: string) => name,
    Pressable: ({
      accessibilityLabel,
      disabled,
      onPress,
      children,
    }: {
      accessibilityLabel?: string;
      disabled?: boolean;
      onPress?: () => void;
      children?: ReactNode;
    }) =>
      createElement(
        "button",
        {
          type: "button",
          "aria-label": accessibilityLabel,
          disabled: Boolean(disabled),
          onClick: onPress,
        },
        children,
      ),
    ScrollView: (props: Record<string, unknown> & { children?: ReactNode }) => {
      native.scroll = props;
      return createElement("div", { "data-list": "scroll" }, props.children);
    },
    StyleSheet: { create: <T,>(styles: T) => styles },
    Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
    View: ({
      testID,
      style,
      children,
    }: {
      testID?: string;
      style?: unknown;
      children?: ReactNode;
    }) => {
      const flat = flattenStyle(style);
      return createElement(
        "div",
        {
          "data-testid": testID,
          style: typeof flat.top === "number" ? { top: `${flat.top}px` } : undefined,
        },
        children,
      );
    },
  };
});

vi.mock("react-native-reanimated", async () => {
  const { View } = await import("react-native");
  const transition = () => ({
    duration: () => ({ reduceMotion: () => ({}) }),
  });
  return {
    default: { View },
    FadeIn: transition(),
    FadeOut: transition(),
    ReduceMotion: { System: "system" },
  };
});

vi.mock("expo-symbols", async () => {
  const { createElement } = await import("react");
  return {
    SymbolView: ({ name, fallback }: { name: string; fallback?: ReactNode }) =>
      native.os === "android" ? fallback : createElement("span", { "data-icon": name }),
  };
});

vi.mock("@react-native-vector-icons/ionicons", async () => {
  const { createElement } = await import("react");
  return {
    default: ({ name }: { name: string }) => createElement("span", { "data-icon": name }),
  };
});

vi.mock("./thread-scroll-surface", () => ({
  ThreadScrollSurface: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("./thread-list-controls", () => ({
  JumpToLatestButton: ({ insetEnd }: { insetEnd: number }) =>
    createElement("div", { "data-inset-end": String(insetEnd) }),
}));

vi.mock("../../lib/appearance/appearance", () => ({
  getCachedAppearancePreference: () => "light",
  mobileTokens: () => ({ mutedForeground: "muted" }),
  resolveMobileAppearance: () => "light",
  subscribeAppearance: () => () => undefined,
}));

type ListProps = ComponentProps<typeof ThreadMessageList>;

function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return (style as Record<string, unknown>) ?? {};
}

function scroll(overrides: { showPinnedPage?: boolean; detached?: boolean } = {}) {
  return {
    helperViewport: { current: null },
    pinnedList: { current: null },
    list: { current: null },
    showPinnedPage: overrides.showPinnedPage ?? false,
    pinnedTarget: null,
    pinnedNewerCursor: null,
    behavior: { current: { onLayout: () => undefined, jumpToLatest: () => undefined } },
    state: { detached: overrides.detached ?? false, unread: false },
    jumpTarget: null,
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

it("shows the unread jump pill for older-page targets and hides it on pinned pages", async () => {
  const onPress = vi.fn();
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          unreadJump: {
            target: { kind: "older-page", seq: 11 },
            top: 78,
            loading: false,
            onPress,
            onSeen: vi.fn(),
          },
        }),
      ),
    ),
  );
  const pillContainer = container.querySelector<HTMLElement>(
    '[data-testid="thread-unread-jump-pill"]',
  );
  const pillButton = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Jump to new messages"]',
  );
  expect(pillContainer?.style.top).toBe("78px");
  expect(pillButton?.textContent).toContain("New messages");
  expect(pillButton?.disabled).toBe(false);
  act(() => pillButton?.click());
  expect(onPress).toHaveBeenCalledTimes(1);

  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          unreadJump: {
            target: { kind: "older-page", seq: 11 },
            top: 78,
            loading: true,
            onPress,
            onSeen: vi.fn(),
          },
        }),
      ),
    ),
  );
  const loadingButton = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Jump to new messages"]',
  );
  expect(loadingButton?.disabled).toBe(true);
  expect(loadingButton?.querySelector('[role="progressbar"]')).not.toBeNull();

  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          showPinnedPage: true,
          unreadJump: {
            target: { kind: "older-page", seq: 11 },
            top: 78,
            loading: false,
            onPress,
            onSeen: vi.fn(),
          },
        }),
      ),
    ),
  );
  expect(container.querySelector('[data-testid="thread-unread-jump-pill"]')).toBeNull();
  await act(async () => root.unmount());
});

it("invalidates stale target cell layout when unread target arrives and waits while ready=false", async () => {
  const onSeen = vi.fn();
  const item = {
    kind: "message" as const,
    message: {
      id: "m1",
      seq: 1,
      role: "bot" as const,
      blocks: [{ kind: "text" as const, text: "hi" }],
    },
  };
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          liveItems: [item],
          unreadJump: {
            target: { kind: "none" },
            top: 78,
            loading: false,
            ready: false,
            onPress: vi.fn(),
            onSeen,
          },
        }),
      ),
    ),
  );
  const Cell = native.flat?.CellRendererComponent as (props: Record<string, unknown>) => ReactNode;
  const onLayoutList = native.flat?.onLayout as (e: unknown) => void;
  act(() => onLayoutList({ nativeEvent: { layout: { height: 800 } } }));

  // Cell measures pre-divider height (590 -> 690 <= 720) while target is none and ready is false.
  let cellOnLayout!: (e: unknown) => void;
  const onFocusCapture = vi.fn();
  const cellElement = Cell({
    cellKey: "m1",
    onFocusCapture,
    onLayout: undefined,
    style: {},
    children: null,
  }) as { props: { onLayout: (e: unknown) => void; onFocusCapture: unknown } };
  expect(cellElement.props.onFocusCapture).toBe(onFocusCapture);
  cellOnLayout = cellElement.props.onLayout;
  act(() => cellOnLayout({ nativeEvent: { layout: { y: 100, height: 590 } } }));

  // Unread target arrives for m1 while ready=false -> must not dismiss using stale layout.
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          liveItems: [item],
          unreadJump: {
            target: { kind: "message", messageId: "m1" },
            dividerMessageId: "m1",
            top: 78,
            loading: false,
            ready: false,
            onPress: vi.fn(),
            onSeen,
          },
        }),
      ),
    ),
  );
  expect(onSeen).not.toHaveBeenCalled();

  // Ready becomes true, still waiting for fresh post-divider layout (stale layout was invalidated).
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          liveItems: [item],
          unreadJump: {
            target: { kind: "message", messageId: "m1" },
            dividerMessageId: "m1",
            top: 78,
            loading: false,
            ready: true,
            onPress: vi.fn(),
            onSeen,
          },
        }),
      ),
    ),
  );
  expect(onSeen).not.toHaveBeenCalled();

  // Fresh post-divider layout pushes top past visibleTopY (800 - 80 = 720) -> pill shows!
  act(() => cellOnLayout({ nativeEvent: { layout: { y: 100, height: 640 } } }));
  expect(container.querySelector('[data-testid="thread-unread-jump-pill"]')).not.toBeNull();
  expect(onSeen).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it("keeps cached target layout when readSeq=-1 (hasDivider=false) so pill shows without a second onLayout", async () => {
  const onSeen = vi.fn();
  const item = {
    kind: "message" as const,
    message: {
      id: "m0",
      seq: 0,
      role: "bot" as const,
      blocks: [{ kind: "text" as const, text: "very tall unread message" }],
    },
  };
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          liveItems: [item],
          unreadJump: {
            target: { kind: "none" },
            dividerMessageId: null,
            top: 78,
            loading: false,
            ready: true,
            onPress: vi.fn(),
            onSeen,
          },
        }),
      ),
    ),
  );
  const Cell = native.flat?.CellRendererComponent as (props: Record<string, unknown>) => ReactNode;
  const onLayoutList = native.flat?.onLayout as (e: unknown) => void;
  act(() => onLayoutList({ nativeEvent: { layout: { height: 800 } } }));
  const cellElement = Cell({
    cellKey: "m0",
    onLayout: undefined,
    style: {},
    children: null,
  }) as { props: { onLayout: (e: unknown) => void } };
  // Tall message (y=112, height=1200 -> top=1312 > visibleTopY 720) lays out while readSeq=null.
  act(() => cellElement.props.onLayout({ nativeEvent: { layout: { y: 112, height: 1200 } } }));

  // markRead resolves with readSeq=-1 (hasDivider=false); RN never re-fires onLayout for m0.
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          liveItems: [item],
          unreadJump: {
            target: { kind: "message", messageId: "m0" },
            dividerMessageId: null,
            top: 78,
            loading: false,
            ready: true,
            onPress: vi.fn(),
            onSeen,
          },
        }),
      ),
    ),
  );
  expect(container.querySelector('[data-testid="thread-unread-jump-pill"]')).not.toBeNull();
  expect(onSeen).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});

it("keeps cached target layout when another message updates and rebuilds liveItems wrappers", async () => {
  const onSeen = vi.fn();
  const targetMessage = {
    id: "m1",
    seq: 1,
    role: "bot" as const,
    blocks: [{ kind: "text" as const, text: "unread message" }],
  };
  const streamingMessage = (text: string) => ({
    id: "m2",
    seq: 2,
    role: "bot" as const,
    blocks: [{ kind: "text" as const, text }],
  });
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          liveItems: [
            { kind: "message" as const, message: streamingMessage("a") },
            { kind: "message" as const, message: targetMessage },
          ],
          unreadJump: {
            target: { kind: "message", messageId: "m1" },
            dividerMessageId: "m1",
            top: 78,
            loading: false,
            ready: true,
            onPress: vi.fn(),
            onSeen,
          },
        }),
      ),
    ),
  );
  const Cell = native.flat?.CellRendererComponent as (props: Record<string, unknown>) => ReactNode;
  const onLayoutList = native.flat?.onLayout as (e: unknown) => void;
  const onScrollList = native.flat?.onScroll as (e: unknown) => void;
  act(() => onLayoutList({ nativeEvent: { layout: { height: 800 } } }));
  const cellElement = Cell({
    cellKey: "m1",
    onLayout: undefined,
    style: {},
    children: null,
  }) as { props: { onLayout: (e: unknown) => void } };
  act(() => cellElement.props.onLayout({ nativeEvent: { layout: { y: 800, height: 200 } } }));
  expect(container.querySelector('[data-testid="thread-unread-jump-pill"]')).not.toBeNull();

  // Streaming tick on m2 allocates a new wrapper object around the same targetMessage.
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          liveItems: [
            { kind: "message" as const, message: streamingMessage("ab") },
            { kind: "message" as const, message: targetMessage },
          ],
          unreadJump: {
            target: { kind: "message", messageId: "m1" },
            dividerMessageId: "m1",
            top: 78,
            loading: false,
            ready: true,
            onPress: vi.fn(),
            onSeen,
          },
        }),
      ),
    ),
  );
  // Scrolling up to m1 (top=1000 <= 300 + 800 - 80 = 1020) dismisses without a second onLayout.
  act(() =>
    onScrollList({
      nativeEvent: { contentOffset: { y: 300 }, layoutMeasurement: { height: 800 } },
    }),
  );
  expect(onSeen).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[data-testid="thread-unread-jump-pill"]')).toBeNull();
  await act(async () => root.unmount());
});

it("keeps cached post-divider layout when divider mounted while showingSaved (target=none)", async () => {
  const onSeen = vi.fn();
  const item = {
    kind: "message" as const,
    message: {
      id: "m1",
      seq: 1,
      role: "bot" as const,
      blocks: [{ kind: "text" as const, text: "tall unread with divider" }],
    },
  };
  const root = createRoot(container);
  // markRead beat threads/get while showingSaved=true: target is none, dividerMessageId is already m1.
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          liveItems: [item],
          unreadJump: {
            target: { kind: "none" },
            dividerMessageId: "m1",
            top: 78,
            loading: false,
            ready: true,
            onPress: vi.fn(),
            onSeen,
          },
        }),
      ),
    ),
  );
  const Cell = native.flat?.CellRendererComponent as (props: Record<string, unknown>) => ReactNode;
  const onLayoutList = native.flat?.onLayout as (e: unknown) => void;
  act(() => onLayoutList({ nativeEvent: { layout: { height: 800 } } }));
  const cellElement = Cell({
    cellKey: "m1",
    onLayout: undefined,
    style: {},
    children: null,
  }) as { props: { onLayout: (e: unknown) => void } };
  // Post-divider frame measured while target is still none (top=900 > visibleTopY 720).
  act(() => cellElement.props.onLayout({ nativeEvent: { layout: { y: 100, height: 800 } } }));

  // threads/get settles with the same messages (showingSaved=false -> target arrives, divider unchanged).
  await act(async () =>
    root.render(
      createElement(
        ThreadMessageList,
        listProps({
          liveItems: [item],
          unreadJump: {
            target: { kind: "message", messageId: "m1" },
            dividerMessageId: "m1",
            top: 78,
            loading: false,
            ready: true,
            onPress: vi.fn(),
            onSeen,
          },
        }),
      ),
    ),
  );
  expect(container.querySelector('[data-testid="thread-unread-jump-pill"]')).not.toBeNull();
  expect(onSeen).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
