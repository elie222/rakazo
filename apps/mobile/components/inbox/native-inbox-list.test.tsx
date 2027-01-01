// @vitest-environment ctrl-dom

import { darkTokens, lightTokens } from "@rakazo/ui-tokens";
import type { ReactElement, ReactNode } from "react";
import { act, useContext } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setAppearancePreference } from "../../lib/appearance/appearance";
import { NativeListRowContext } from "../native/native-list-row";
import { ChatTileMenu, PinnedTileLayout } from "./chat-tile-menu.ios";
import type { OpenSwipe } from "./inbox-swipe-context";
import { InboxSwipeContext } from "./inbox-swipe-context";
import { NativeInboxList } from "./native-inbox-list.ios";

type Modifier = { name: string; value: unknown };

const swift = vi.hoisted(() => ({
  scheme: "light",
  appearanceChanged: () => {},
  geometry: [] as Array<(frame: { width: number }) => void>,
  layout: null as null | ((event: { nativeEvent: { layout: { width: number } } }) => void),
  safeArea: { bottom: 0, left: 0, right: 0 },
  openSwipe: null as { current: OpenSwipe | null } | null,
  scrolls: [] as Array<[number | null, number]>,
  overlay: null as null | {
    pills: { above?: { index: number }; below?: { index: number } };
    onJump: (direction: "above" | "below", pill: { index: number }) => void;
  },
}));

// Tests load the shared module; the list rows are the iOS one.
vi.mock("../native/native-row", () => import("../native/native-row.ios"));
vi.mock("@expo/ui/swift-ui", () => {
  const box =
    (name: string) =>
    ({ children, modifiers }: { children?: ReactNode; modifiers?: Modifier[] }) => (
      <div
        data-ui={name}
        data-background={
          modifiers?.find((modifier) => modifier.name === "listRowBackground")?.value
        }
        data-modifiers={(modifiers ?? []).map((modifier) => modifier.name).join(" ")}
      >
        {children}
      </div>
    );
  return {
    ContextMenu: Object.assign(box("ContextMenu"), {
      Trigger: box("Trigger"),
      Items: box("Items"),
      Preview: box("Preview"),
    }),
    Group: box("Group"),
    HStack: box("HStack"),
    Host: box("Host"),
    List: box("List"),
    Menu: ({
      label,
      children,
      modifiers,
      onPrimaryAction,
    }: {
      label?: ReactNode;
      children?: ReactNode;
      modifiers?: Modifier[];
      onPrimaryAction?: () => void;
    }) => (
      <div
        data-ui="Menu"
        data-modifiers={(modifiers ?? []).map((modifier) => modifier.name).join(" ")}
      >
        <button type="button" data-ui="MenuLabel" onClick={onPrimaryAction}>
          {label}
        </button>
        <div data-ui="MenuItems">{children}</div>
      </div>
    ),
    RNHostView: box("RNHostView"),
    Rectangle: box("Rectangle"),
    Spacer: box("Spacer"),
    VStack: box("VStack"),
  };
});
vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const modifier = (name: string) => (value: unknown) => {
    if (name === "onGeometryChange")
      swift.geometry.push(value as (frame: { width: number }) => void);
    return { name, value };
  };
  return {
    ...Object.fromEntries(
      [
        "buttonStyle",
        "contentShape",
        "foregroundStyle",
        "frame",
        "ignoreSafeArea",
        "listRowBackground",
        "listRowInsets",
        "listRowSeparator",
        "listSectionMargins",
        "listStyle",
        "menuIndicator",
        "menuStyle",
        "onAppear",
        "onDisappear",
        "onGeometryChange",
        "onScrollPhaseChange",
        "padding",
        "refreshable",
        "scrollContentBackground",
      ].map((name) => [name, modifier(name)]),
    ),
    shapes: { roundedRectangle: () => ({}) },
  };
});
vi.mock("react-native", () => ({
  Appearance: {
    getColorScheme: () => swift.scheme,
    addChangeListener: (listener: () => void) => {
      swift.appearanceChanged = listener;
    },
    setColorScheme: vi.fn(),
  },
  findNodeHandle: () => 1,
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({
    children,
    style,
    pointerEvents,
    onLayout,
  }: {
    children?: ReactNode;
    style?: { width?: number; flex?: number };
    pointerEvents?: string;
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  }) => {
    if (onLayout) swift.layout = onLayout;
    return (
      <div data-ui="View" data-width={style?.width} data-pointer-events={pointerEvents}>
        {children}
      </div>
    );
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => swift.safeArea,
}));
vi.mock("../../lib/layout/floating-header", () => ({
  useFloatingHeaderInset: () => 0,
  useTopBarInset: () => 0,
}));
vi.mock("../../lib/native/native-controls", () => ({ iosAtLeast: () => true }));
vi.mock("../../lib/native/native-list-scroll", () => ({
  canScrollNativeList: true,
  scrollNativeListToRow: (tag: number | null, row: number) => {
    swift.scrolls.push([tag, row]);
    return Promise.resolve(true);
  },
}));
vi.mock("./chat-menu-items.ios", () => ({
  ChatMenuItems: ({ onAction }: { onAction: (action: string) => void }) => (
    <button type="button" data-ui="UnpinAction" onClick={() => onAction("unpin")} />
  ),
}));
vi.mock("./unread-jump-overlay", () => ({
  UnreadJumpOverlay: (props: NonNullable<typeof swift.overlay>) => {
    swift.overlay = props;
    return null;
  },
}));

type Item = { key: string; swipe: boolean };

/** A chat row as the native list sees it: it reads the row context the list gives it. */
function Row({ item }: { item: Item }) {
  const row = useContext(NativeListRowContext);
  const modifiers = row?.modifiers as unknown as Modifier[] | undefined;
  const insets = modifiers?.find((modifier) => modifier.name === "listRowInsets")?.value as
    | { trailing: number }
    | undefined;
  swift.openSwipe = useContext(InboxSwipeContext);
  return (
    <span
      data-row={item.key}
      data-native={modifiers?.map((modifier) => modifier.name).join(" ") ?? ""}
      data-trailing={insets?.trailing}
      data-width={row?.width}
    />
  );
}

let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  swift.geometry = [];
  swift.layout = null;
  swift.safeArea = { bottom: 0, left: 0, right: 0 };
  container = document.createElement("div");
});
afterEach(() => vi.unstubAllGlobals());

function render(
  data: Item[],
  extra: {
    renderItem?: (args: { item: Item }) => ReactElement;
    empty?: ReactNode;
    header?: ReactNode;
    signals?: Array<{ unread: number; attention: number }>;
    viewport?: { update: () => void; subscribe: () => () => void; has: (key: string) => boolean };
    width?: number;
  } = {},
) {
  const root = createRoot(container);
  act(() =>
    root.render(
      <NativeInboxList<Item>
        data={data}
        keyExtractor={(item) => item.key}
        renderItem={extra.renderItem ?? (({ item }) => <Row item={item} />)}
        isNativeRow={(item) => item.swipe}
        header={extra.header}
        empty={extra.empty}
        footer={<span data-footer />}
        sideInsets={{ left: 8, right: 8 }}
        width={extra.width ?? 378}
        avatarViewport={
          (extra.viewport ?? {
            update: vi.fn(),
            subscribe: () => () => {},
            has: () => false,
          }) as never
        }
        onRefresh={async () => undefined}
        signals={extra.signals ?? []}
        showJumpPills={extra.signals !== undefined}
      />,
    ),
  );
  // The list draws rows once it has measured the width a row gets.
  act(() => swift.geometry.at(-1)?.({ width: 362 }));
  return root;
}

it("puts chat rows in the list as rows and hosts every other row's content", () => {
  const root = render([
    { key: "heading:work", swipe: false },
    { key: "bot:1", swipe: true },
  ]);
  // A chat row joins the list itself, with the list's row modifiers.
  const chat = container.querySelector<HTMLElement>('[data-row="bot:1"]')!;
  expect(chat.dataset.native).toBe(
    "listRowInsets listRowSeparator listRowBackground onAppear onDisappear",
  );
  expect(chat.closest('[data-ui="RNHostView"]')).toBeNull();
  // A heading is React Native content in a hosted row, outside any row context.
  const heading = container.querySelector<HTMLElement>('[data-row="heading:work"]')!;
  expect(heading.dataset.native).toBe("");
  expect(heading.closest('[data-ui="Group"]')?.getAttribute("data-modifiers")).toBe(
    "listRowInsets listRowSeparator listRowBackground onAppear onDisappear",
  );
  expect(container.querySelector("[data-footer]")).not.toBeNull();
  act(() => root.unmount());
});

it("gives each pinned tile its own native Menu inside the list without row-level ContextMenu", () => {
  const firstOpen = vi.fn();
  const secondOpen = vi.fn();
  const firstAction = vi.fn();
  const secondAction = vi.fn();
  const root = render([{ key: "pinned", swipe: true }], {
    renderItem: () => (
      <PinnedTileLayout
        renderTiles={(width) => [
          <ChatTileMenu
            key="bot-1"
            pinned
            unread={false}
            sections={[]}
            onPress={firstOpen}
            onAction={firstAction}
            onOrganize={firstAction}
            onEditSection={firstAction}
          >
            <span data-tile="first" data-tile-width={width} />
          </ChatTileMenu>,
          <ChatTileMenu
            key="bot-2"
            pinned
            unread={false}
            sections={[]}
            onPress={secondOpen}
            onAction={secondAction}
            onOrganize={secondAction}
            onEditSection={secondAction}
          >
            <span data-tile="second" data-tile-width={width} />
          </ChatTileMenu>,
        ]}
      />
    ),
  });
  expect(container.querySelector('[data-ui="ContextMenu"]')).toBeNull();
  const menus = Array.from(container.querySelectorAll<HTMLElement>('[data-ui="Menu"]'));
  expect(menus).toHaveLength(2);
  for (const menu of menus) {
    expect(menu.closest('[data-ui="List"]')).not.toBeNull();
    expect(menu.parentElement?.closest('[data-ui="RNHostView"], [data-ui="Host"]')).toBe(
      menu.closest('[data-ui="List"]')?.closest('[data-ui="Host"]'),
    );
    expect(menu.dataset.modifiers).toBe("menuStyle buttonStyle menuIndicator contentShape");
    expect(
      menu.querySelector(
        '[data-ui="MenuLabel"] [data-ui="RNHostView"] [data-pointer-events="none"] [data-tile-width="115"]',
      ),
    ).not.toBeNull();
  }
  act(() => {
    menus[1]?.querySelector<HTMLButtonElement>('[data-ui="MenuLabel"]')?.click();
    menus[1]?.querySelector<HTMLButtonElement>('[data-ui="UnpinAction"]')?.click();
  });
  expect(firstOpen).not.toHaveBeenCalled();
  expect(secondOpen).toHaveBeenCalledTimes(1);
  expect(firstAction).not.toHaveBeenCalled();
  expect(secondAction).toHaveBeenCalledWith("unpin");
  act(() => root.unmount());
});

it("updates the pinned strip background on system and manual appearance changes", async () => {
  const root = render([{ key: "pinned", swipe: true }], {
    renderItem: () => <PinnedTileLayout renderTiles={() => [<span key="chat" />]} />,
  });
  const background = () =>
    container.querySelector('[data-ui="VStack"]')?.getAttribute("data-background");
  try {
    expect(background()).toBe(lightTokens.background);
    act(() => {
      swift.scheme = "dark";
      swift.appearanceChanged();
    });
    expect(background()).toBe(darkTokens.background);
    await act(async () => {
      await setAppearancePreference("light");
    });
    expect(background()).toBe(lightTokens.background);
  } finally {
    act(() => root.unmount());
    swift.scheme = "light";
    await setAppearancePreference("system");
  }
});

it("gives hosted content the row width the list measures", () => {
  const root = render([
    { key: "heading:work", swipe: false },
    { key: "bot:1", swipe: true },
  ]);
  expect(container.querySelector<HTMLElement>('[data-row="bot:1"]')?.dataset.width).toBe("362");
  const heading = container.querySelector('[data-row="heading:work"]')!;
  expect(heading.closest('[data-ui="View"]')?.getAttribute("data-width")).toBe("362");
  act(() => root.unmount());
});

it.each([
  { resize: "divider drag", before: 378, after: 578, chatInset: 0, beforeRow: 378, afterRow: 578 },
  {
    resize: "rotation with a side status area",
    before: 317,
    after: 309,
    chatInset: 72,
    beforeRow: 317,
    afterRow: 309,
  },
  {
    resize: "rotation with a wide sidebar",
    before: 880,
    after: 840,
    chatInset: 48,
    beforeRow: 720,
    afterRow: 720,
  },
])("fits the sidebar after $resize with the measured spacer offscreen", (scenario) => {
  const { before, after, chatInset, beforeRow, afterRow } = scenario;
  const props = {
    data: [{ key: "bot:1", swipe: true }],
    keyExtractor: (item: Item) => item.key,
    renderItem: ({ item }: { item: Item }) => <Row item={item} />,
    isNativeRow: (item: Item) => item.swipe,
    sideInsets: { left: 0, right: 0 },
    avatarViewport: { update: vi.fn(), subscribe: () => () => {}, has: () => false } as never,
    onRefresh: async () => undefined,
    signals: [],
    showJumpPills: false,
  };
  const root = createRoot(container);
  const row = () => container.querySelector<HTMLElement>('[data-row="bot:1"]')?.dataset;
  swift.safeArea.right = chatInset;
  act(() => root.render(<NativeInboxList<Item> {...props} width={before} />));
  act(() => swift.geometry.at(-1)?.({ width: beforeRow }));
  expect(row()?.trailing).toBe(String((before - beforeRow) / 2));

  swift.safeArea.right = 0;
  act(() => root.render(<NativeInboxList<Item> {...props} width={after} />));
  expect(row()?.width).toBe(String(afterRow));
  expect(row()?.trailing).toBe(String((after - afterRow) / 2));
  act(() => root.unmount());
});

it.each([
  { resize: "narrows", before: 678, after: 412 },
  { resize: "widens", before: 412, after: 678 },
])(
  "keeps rows at the laid-out width when the list $resize before React and the spacer stays offscreen",
  ({ before, after }) => {
    const props = {
      data: [{ key: "bot:1", swipe: true }],
      keyExtractor: (item: Item) => item.key,
      renderItem: ({ item }: { item: Item }) => <Row item={item} />,
      isNativeRow: (item: Item) => item.swipe,
      sideInsets: { left: 0, right: 0 },
      avatarViewport: { update: vi.fn(), subscribe: () => () => {}, has: () => false } as never,
      onRefresh: async () => undefined,
      signals: [],
      showJumpPills: false,
    };
    const root = createRoot(container);
    const row = () => container.querySelector<HTMLElement>('[data-row="bot:1"]')?.dataset;
    act(() => root.render(<NativeInboxList<Item> {...props} width={before} />));
    act(() => swift.geometry.at(-1)?.({ width: before }));
    expect(row()?.width).toBe(String(before));

    // The native list reports its new row width before React's pane width catches up.
    act(() => swift.geometry.at(-1)?.({ width: after }));
    expect(row()?.width).toBe(String(after));

    // React learns the new width; the remounted spacer is offscreen, so it does not measure again.
    act(() => root.render(<NativeInboxList<Item> {...props} width={after} />));
    expect(row()?.width).toBe(String(after));
    act(() => root.unmount());
  },
);

it("does not keep a wide row width after a fold back to the cover display", () => {
  const props = {
    data: [{ key: "bot:1", swipe: true }],
    keyExtractor: (item: Item) => item.key,
    renderItem: ({ item }: { item: Item }) => <Row item={item} />,
    isNativeRow: (item: Item) => item.swipe,
    sideInsets: { left: 0, right: 0 },
    avatarViewport: { update: vi.fn(), subscribe: () => () => {}, has: () => false } as never,
    onRefresh: async () => undefined,
    signals: [],
    showJumpPills: false,
  };
  const root = createRoot(container);
  const row = () => container.querySelector<HTMLElement>('[data-row="bot:1"]')?.dataset;
  act(() => root.render(<NativeInboxList<Item> {...props} width={412} />));
  act(() => swift.geometry.at(-1)?.({ width: 412 }));

  act(() => swift.geometry.at(-1)?.({ width: 678 }));
  act(() => root.render(<NativeInboxList<Item> {...props} width={678} />));
  act(() => root.render(<NativeInboxList<Item> {...props} width={412} />));
  expect(row()?.width).toBe("412");
  act(() => root.unmount());
});

it("shrinks rows after a guttered widen when both spacers are later offscreen", () => {
  const props = {
    data: [{ key: "bot:1", swipe: true }],
    keyExtractor: (item: Item) => item.key,
    renderItem: ({ item }: { item: Item }) => <Row item={item} />,
    isNativeRow: (item: Item) => item.swipe,
    sideInsets: { left: 0, right: 0 },
    avatarViewport: { update: vi.fn(), subscribe: () => () => {}, has: () => false } as never,
    onRefresh: async () => undefined,
    signals: [],
    showJumpPills: false,
  };
  const root = createRoot(container);
  const row = () => container.querySelector<HTMLElement>('[data-row="bot:1"]')?.dataset;
  act(() => root.render(<NativeInboxList<Item> {...props} width={678} />));
  act(() => swift.geometry.at(-1)?.({ width: 678 }));
  expect(row()?.width).toBe("678");

  // Native layout widens before React, then React centres a 720-point column.
  act(() => swift.geometry.at(-1)?.({ width: 1000 }));
  act(() => root.render(<NativeInboxList<Item> {...props} width={1000} />));
  expect(row()?.width).toBe("720");

  // Gutters then settle the native row at the readable width.
  act(() => swift.geometry.at(-1)?.({ width: 720 }));
  expect(row()?.width).toBe("720");

  // Both spacers are offscreen, so the later narrow has to follow the room change.
  act(() => root.render(<NativeInboxList<Item> {...props} width={600} />));
  expect(row()?.width).toBe("600");
  act(() => root.unmount());
});

it("follows the list's laid-out width when the window width React was given is stale", () => {
  const props = {
    data: [{ key: "bot:1", swipe: true }],
    keyExtractor: (item: Item) => item.key,
    renderItem: ({ item }: { item: Item }) => <Row item={item} />,
    isNativeRow: (item: Item) => item.swipe,
    sideInsets: { left: 0, right: 0 },
    avatarViewport: { update: vi.fn(), subscribe: () => () => {}, has: () => false } as never,
    onRefresh: async () => undefined,
    signals: [],
    showJumpPills: false,
  };
  const root = createRoot(container);
  const row = () => container.querySelector<HTMLElement>('[data-row="bot:1"]')?.dataset;
  act(() => root.render(<NativeInboxList<Item> {...props} width={678} />));
  act(() => swift.geometry.at(-1)?.({ width: 678 }));
  expect(row()?.width).toBe("678");

  act(() => swift.layout?.({ nativeEvent: { layout: { width: 412 } } }));
  expect(row()?.width).toBe("412");
  act(() => root.unmount());
});

it("shows the empty state only while there are no rows", () => {
  const root = render([], { empty: <span data-empty /> });
  expect(container.querySelector("[data-empty]")).not.toBeNull();
  act(() => root.unmount());
  const again = render([{ key: "bot:1", swipe: true }], { empty: <span data-empty /> });
  expect(container.querySelector("[data-empty]")).toBeNull();
  act(() => again.unmount());
});

it("dismisses the open swipe before jumping to an unread row", () => {
  swift.scrolls = [];
  const read = { unread: 0, attention: 0 };
  const root = render(
    [
      { key: "bot:1", swipe: true },
      { key: "bot:2", swipe: true },
      { key: "bot:3", swipe: true },
    ],
    {
      header: <span data-header />,
      signals: [read, read, { unread: 1, attention: 0 }],
      // Only the first chat is on screen.
      viewport: { update: vi.fn(), subscribe: () => () => {}, has: (key) => key === "bot:1" },
    },
  );
  const below = swift.overlay?.pills.below;
  expect(below?.index).toBe(2);
  const close = vi.fn(() => {
    expect(swift.scrolls).toEqual([]);
  });
  swift.openSwipe!.current = { id: "swiped", close };
  act(() => swift.overlay?.onJump("below", below!));
  expect(close).toHaveBeenCalledOnce();
  // The header row comes first in the list, so the third chat is its fourth row.
  expect(swift.scrolls).toEqual([[1, 3]]);
  act(() => root.unmount());
});

it("draws no rows until it knows a row's width, so none keeps a wrong first layout", () => {
  const root = createRoot(container);
  act(() =>
    root.render(
      <NativeInboxList<Item>
        data={[{ key: "bot:1", swipe: true }]}
        keyExtractor={(item) => item.key}
        renderItem={({ item }) => <Row item={item} />}
        isNativeRow={(item) => item.swipe}
        sideInsets={{ left: 0, right: 0 }}
        width={362}
        avatarViewport={{ update: vi.fn(), subscribe: () => () => {}, has: () => false } as never}
        onRefresh={async () => undefined}
        signals={[]}
        showJumpPills={false}
      />,
    ),
  );
  expect(container.querySelector('[data-row="bot:1"]')).toBeNull();
  act(() => swift.geometry.at(-1)?.({ width: 362 }));
  expect(container.querySelector('[data-row="bot:1"]')).not.toBeNull();
  act(() => root.unmount());
});

it("counts every chat as below while only the rows above the chats are on screen", () => {
  const read = { unread: 0, attention: 0 };
  const root = render(
    [
      { key: "bot:1", swipe: true },
      { key: "bot:2", swipe: true },
    ],
    {
      header: <span data-header />,
      signals: [read, { unread: 1, attention: 0 }],
      // A tall activity strip fills the screen.
      viewport: { update: vi.fn(), subscribe: () => () => {}, has: (key) => key === "header" },
    },
  );
  expect(swift.overlay?.pills.below?.index).toBe(1);
  act(() => root.unmount());
});

it("keeps the same native list when the pills hide, as during a refresh", () => {
  const props = {
    data: [{ key: "bot:1", swipe: true }],
    keyExtractor: (item: Item) => item.key,
    renderItem: ({ item }: { item: Item }) => <Row item={item} />,
    isNativeRow: (item: Item) => item.swipe,
    sideInsets: { left: 0, right: 0 },
    width: 362,
    avatarViewport: { update: vi.fn(), subscribe: () => () => {}, has: () => false } as never,
    onRefresh: async () => undefined,
    signals: [{ unread: 0, attention: 0 }],
  };
  const root = createRoot(container);
  act(() => root.render(<NativeInboxList<Item> {...props} showJumpPills />));
  act(() => swift.geometry.at(-1)?.({ width: 362 }));
  const host = container.querySelector('[data-ui="Host"]');
  act(() => root.render(<NativeInboxList<Item> {...props} showJumpPills={false} />));
  expect(container.querySelector('[data-ui="Host"]')).toBe(host);
  act(() => root.unmount());
});

it("keeps cover-display rows inside the usable column when native reports a slightly wider row", () => {
  const props = {
    data: [{ key: "bot:1", swipe: true }],
    keyExtractor: (item: Item) => item.key,
    renderItem: ({ item }: { item: Item }) => <Row item={item} />,
    isNativeRow: (item: Item) => item.swipe,
    sideInsets: { left: 0, right: 24 },
    avatarViewport: { update: vi.fn(), subscribe: () => () => {}, has: () => false } as never,
    onRefresh: async () => undefined,
    signals: [],
    showJumpPills: false,
  };
  const root = createRoot(container);
  const row = () => container.querySelector<HTMLElement>('[data-row="bot:1"]')?.dataset;
  act(() => root.render(<NativeInboxList<Item> {...props} width={402} />));
  // The Duo cover list can report a few points past the pane. The status column is 24.
  act(() => swift.geometry.at(-1)?.({ width: 390 }));
  expect(row()?.width).toBe("378");
  act(() => root.unmount());
});
