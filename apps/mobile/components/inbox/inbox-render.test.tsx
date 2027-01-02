// @vitest-environment ctrl-dom

import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import type { CSSProperties, ReactElement, ReactNode } from "react";
import { act, cloneElement, useEffect, useMemo, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MobileBot } from "../../lib/api/mobile-types";
import { resetI18nForTests, setDeviceDateFormatForTests } from "../../lib/i18n/i18n";
import { askForModelBeforeFirstBot, createInboxBot } from "../../lib/inbox/create-inbox-bot";
import { formatThreadTime } from "../../lib/inbox/inbox";
import { onInboxChanged } from "../../lib/inbox/inbox-changes";
import { retainInboxValue } from "../../lib/inbox/inbox-retention";
import type { InboxItem, InboxSpace } from "../../lib/inbox/inbox-spaces";
import { inboxItemKey, spaceInboxItems } from "../../lib/inbox/inbox-spaces";
import { useCollapsedSections } from "../../lib/inbox/sections/use-collapsed-sections";
import { useInboxDay } from "../../lib/inbox/use-inbox-day";
import { useInboxView } from "../../lib/inbox/use-inbox-view";
import { scheduleFocusPrompt } from "../../lib/notifications/focus-prompt";
import type { SaveSend } from "../../lib/query/query";
import { searchSheetRows } from "../../lib/search/search-sheet";
import type { NativeRowMenu } from "../native/native-row";
import { AccountChatRow, AccountHeading, AccountPinnedRow } from "./account-inboxes";
import { useInboxRenderItem } from "./inbox-render-item";
import { BotRow, SelectedChatContext } from "./inbox-rows";

type MenuProps = {
  actions: { id: string; title: string; attributes?: { disabled?: boolean } }[];
  onPressAction: (event: { nativeEvent: { event: string } }) => void;
  children?: ReactNode;
};
const ui = vi.hoisted(() => ({
  focused: true,
  appStateListener: undefined as ((state: string) => void) | undefined,
  previews: 0,
  push: vi.fn(),
  menus: [] as MenuProps[],
  rowMenus: [] as NativeRowMenu[],
  a11yActions: new Map<string, (event: { nativeEvent: { actionName: string } }) => void>(),
  swipeRows: [] as string[],
  avatars: [] as string[],
  chevronStarts: [] as number[],
  chevronTargets: [] as number[],
  rpc: vi.fn(),
  alert: vi.fn(),
  spaceId: "space-a",
  spaceSeq: 0,
  sameSession: true,
  setSearchInbox: vi.fn(),
  addToSearchInbox: vi.fn(),
  searchInboxSession: vi.fn(),
  hapticSuccess: vi.fn(),
  loadCollapsedSections: vi.fn(),
  saveCollapsedSections: vi.fn(),
}));

vi.mock("react-native", () => {
  const flatten = (style: unknown): CSSProperties =>
    Object.assign({}, ...[style].flat(Number.POSITIVE_INFINITY).filter(Boolean));
  return {
    I18nManager: { isRTL: false },
    Alert: { alert: ui.alert },
    AppState: {
      addEventListener: (_event: string, listener: (state: string) => void) => {
        ui.appStateListener = listener;
        return { remove: () => (ui.appStateListener = undefined) };
      },
    },
    Platform: { OS: "ios" },
    PlatformColor: (name: string) => name,
    StyleSheet: { create: <T,>(styles: T) => styles },
    useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
    View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    Pressable: ({
      children,
      accessibilityLabel,
      accessibilityState,
      accessibilityValue,
      onPress,
      onLongPress,
      accessibilityActions,
      onAccessibilityAction,
      style,
    }: {
      children?: ReactNode;
      accessibilityActions?: Array<{ name: string }>;
      onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
      accessibilityLabel?: string;
      accessibilityState?: { expanded?: boolean };
      accessibilityValue?: { text?: string };
      onPress?: () => void;
      onLongPress?: () => void;
      style?: unknown;
    }) => (
      <button
        type="button"
        aria-label={accessibilityLabel}
        aria-expanded={accessibilityState?.expanded}
        data-value={accessibilityValue?.text}
        data-long-press={onLongPress ? "true" : undefined}
        data-actions={accessibilityActions?.map((action) => action.name).join(" ")}
        ref={() => {
          if (accessibilityLabel && onAccessibilityAction)
            ui.a11yActions.set(accessibilityLabel, onAccessibilityAction);
        }}
        data-min-height={
          flatten(typeof style === "function" ? style({ pressed: false }) : style).minHeight
        }
        onClick={onPress}
      >
        {children}
      </button>
    ),
  };
});
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
  Easing: { out: (easing: unknown) => easing, cubic: "cubic" },
  ReduceMotion: { System: "system" },
  useAnimatedStyle: (style: () => unknown) => style(),
  useSharedValue: (value: number) => {
    const [shared] = useState(() => {
      ui.chevronStarts.push(value);
      return { value };
    });
    return shared;
  },
  withTiming: (value: number) => {
    ui.chevronTargets.push(value);
    return value;
  },
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (props: MenuProps) => {
    ui.menus.push(props);
    return props.children;
  },
}));
// On iOS a heading's menu is the native list row's long-press menu.
vi.mock("../native/native-row", () => ({
  NativeRow: ({ menu, children }: { menu?: NativeRowMenu; children: ReactNode }) => {
    if (menu) ui.rowMenus.push(menu);
    return children;
  },
}));
vi.mock("expo-router", () => {
  const router = { push: ui.push };
  return {
    router,
    useRouter: () => router,
    // The inbox's focus: expo-router reruns the effect when focus returns.
    useFocusEffect: (effect: () => (() => void) | undefined) => {
      const focused = ui.focused;
      useEffect(() => (focused ? effect() : undefined), [effect, focused]);
    },
  };
});
// The real server client reads React Native's __DEV__ global, which tests do not define.
vi.mock("../../lib/api/api-server", () => ({}));
vi.mock("./account-switching", () => ({
  accountServer: () => ({ apiBase: "", headers: {} }),
  useAccountSwitching: () => ({ canAct: () => true, switchToAccount: vi.fn() }),
}));
vi.mock("../../lib/api/api", () => ({
  rpc: ui.rpc,
  captureApiRequestContext: async (spaceId: string | null = "space-selected") => ({
    headers: { "x-rakazo-space-id": spaceId },
  }),
  selectedSpaceId: () => ui.spaceId,
  spaceSelectionSeq: () => ui.spaceSeq,
}));
vi.mock("../../lib/api/session", () => ({ currentSessionGeneration: () => 1 }));
/** The caller's save: it pins every request to the Space it names, as `useSave` does. */
function sendTo(spaceId?: string): SaveSend {
  const options = spaceId
    ? { requestContext: { headers: { "x-rakazo-space-id": spaceId } } }
    : undefined;
  return (proc, input) => ui.rpc(proc, input, options);
}
vi.mock("../../lib/native/haptics", () => ({ hapticSuccess: ui.hapticSuccess }));
vi.mock("../../lib/native/native", () => ({
  native: {},
  useThemedStyles: (factory: () => unknown) => useMemo(factory, [factory]),
}));
vi.mock("../../lib/appearance/appearance", () => ({ mobileTokens: () => ({}) }));
// The row's avatar freezes while the row is scrolled out of view.
vi.mock("../../lib/bots/avatar-life", () => ({
  AvatarRow: ({ id, children }: { id: string; children: ReactNode }) => (
    <i data-row={id}>{children}</i>
  ),
}));
// Counts row executions: every bot row render builds its preview once.
vi.mock("../../lib/messages/preview", () => ({
  previewSnippet: (text: string) => {
    ui.previews++;
    return text;
  },
}));
vi.mock("../../lib/inbox/sections/collapsed-sections", () => ({
  loadCollapsedSections: ui.loadCollapsedSections,
  saveCollapsedSections: ui.saveCollapsedSections,
}));
vi.mock("../../lib/search/search-inbox", () => ({
  setSearchInbox: ui.setSearchInbox,
  addToSearchInbox: ui.addToSearchInbox,
  searchInboxSession: ui.searchInboxSession,
  isSearchInboxSession: (askedIn: { generation: number; apiBase: string }) => {
    const current = ui.searchInboxSession();
    return (
      ui.sameSession &&
      askedIn.generation === current.generation &&
      askedIn.apiBase === current.apiBase
    );
  },
}));
vi.mock("../../lib/notifications/focus-prompt", () => ({
  allowFocusPrompt: vi.fn(),
  scheduleFocusPrompt: vi.fn(),
}));
vi.mock("../bots/bot-avatar", () => ({
  BotAvatar: ({
    identity,
    activity,
    muted,
    motion,
  }: {
    identity: string;
    activity?: string;
    muted?: boolean;
    motion?: string;
  }) => {
    ui.avatars.push(identity);
    return (
      <b
        data-identity={identity}
        data-activity={activity ?? ""}
        data-muted={String(Boolean(muted))}
        data-motion={motion}
      />
    );
  },
}));
vi.mock("../bots/group-avatar", () => ({ GroupAvatar: () => null }));
// Rows in the current space carry the iOS swipe host and its long-press menu.
vi.mock("./inbox-swipe-row", () => ({
  InboxSwipeRow: ({
    rowKey,
    sections = [],
    children,
  }: {
    rowKey: string;
    sections?: { id: string }[];
    children: ReactElement;
  }) => {
    ui.swipeRows.push([rowKey, ...sections.map((section) => section.id)].join(" "));
    return children;
  },
}));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));

const action = vi.fn();
const callbacks = {
  appearance: "light" as const,
  botAction: action,
  chooseInboxSpace: action,
  confirmDeleteSpace: action,
  createBotInSpace: action,
  deleteSection: action,
  editSectionFromMenu: action,
  promptRenameSection: action,
  groupAction: action,
  openBot: action,
  openGroup: action,
  organizeBot: action,
  organizeFromMenu: action,
  organizeGroup: action,
  sharing: false,
  snoozeChat: action,
  spaces: [],
  spaceBusy: false,
  spaceRecoveryId: null,
  toggleCollapsed: action,
};

let onRenderItem: ((renderItem: unknown) => void) | undefined;
function List({
  items,
  spaceId = "space-1",
  day = 0,
  options,
}: {
  items: InboxItem[];
  spaceId?: string;
  day?: number;
  options?: Partial<Parameters<typeof useInboxRenderItem>[0]>;
}) {
  const renderItem = useInboxRenderItem({ now: 0, ...callbacks, ...options, day, spaceId });
  onRenderItem?.(renderItem);
  // Keyed like the inbox's FlatList.
  return items.map((item) => cloneElement(renderItem({ item }), { key: inboxItemKey(item) }));
}

function DayList({ items }: { items: InboxItem[] }) {
  return <List items={items} day={useInboxDay()} />;
}

let container: HTMLDivElement;
let root: Root;
const render = (element: ReactNode) => act(() => root.render(element));
const rowLabels = () =>
  Array.from(container.querySelectorAll("button"), (button) => button.getAttribute("aria-label"));

beforeEach(() => {
  ui.searchInboxSession.mockReset().mockReturnValue({ generation: 7, apiBase: "http://api.test" });
  ui.sameSession = true;
  ui.hapticSuccess.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(ui, {
    focused: true,
    previews: 0,
    menus: [],
    rowMenus: [],
    swipeRows: [],
    avatars: [],
    chevronStarts: [],
    chevronTargets: [],
  });
  onRenderItem = undefined;
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function measure(retain: boolean) {
  let previousRenderItem: unknown;
  onRenderItem = (renderItem) => {
    // Parent renders must not hand the list a new renderer, or every row would render.
    if (previousRenderItem) expect(renderItem).toBe(previousRenderItem);
    previousRenderItem = renderItem;
  };
  const items = (bots: MobileBot[]) => bots.map((bot) => ({ type: "bot" as const, bot }));
  let bots = Array.from({ length: 30 }, (_, index) => ({
    id: `bot-${index}`,
    name: `Helper ${index}`,
    spaceId: "space-1",
    preview: "",
    color: "gray",
    status: "idle",
    notifyOnFinish: true,
    unread: false,
  })) as MobileBot[];
  ui.previews = 0;
  render(<List items={items(bots)} />);
  const mount = ui.previews;
  for (let poll = 0; poll < 12; poll++) {
    const fetched = structuredClone(bots);
    bots = retain ? retainInboxValue(bots, fetched) : fetched;
    // Force parent rendering too, as with activity/refresh state changes.
    render(<List items={items(bots)} />);
  }
  const idle = ui.previews - mount;
  const fetched = structuredClone(bots);
  fetched[0]!.status = "running";
  fetched[0]!.unread = true;
  bots = retain ? retainInboxValue(bots, fetched) : fetched;
  render(<List items={items(bots)} />);
  act(() => root.unmount());
  root = createRoot(container);
  return { mount, idle, changed: ui.previews - mount - idle };
}

it("skips unchanged inbox rows for 12 idle polls and renders the changed bot", () => {
  // Without retained poll results every row renders on every poll.
  expect(measure(false)).toEqual({ mount: 30, idle: 360, changed: 30 });
  expect(measure(true)).toEqual({ mount: 30, idle: 0, changed: 1 });
});

it.each(["midnight", "focus", "foreground"])(
  "refreshes unchanged bot and group timestamps on %s",
  (trigger) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 10, 23, 59));
    const today = new Date(2026, 9, 10, 12, 30).toISOString();
    const sixDaysAgo = new Date(2026, 9, 4, 12, 30).toISOString();
    // Keep the response and every row object identical throughout the date change.
    const items = [today, sixDaysAgo].flatMap((updatedAt): InboxItem[] => [
      { type: "bot", bot: { id: updatedAt, name: "Helper", preview: "", updatedAt } as MobileBot },
      {
        type: "group",
        group: { id: updatedAt, name: "Team", preview: "", members: [], updatedAt },
      } as unknown as InboxItem,
    ]);
    const labels = (todayTime: string, weekTime: string) => [
      `Helper, ${todayTime}, No messages yet`,
      `Team, ${todayTime}`,
      `Helper, ${weekTime}, No messages yet`,
      `Team, ${weekTime}`,
    ];
    try {
      render(<DayList items={items} />);
      const weekday = formatThreadTime(sixDaysAgo, new Date(2026, 9, 10));
      const todayTime = formatThreadTime(today, new Date(2026, 9, 10));
      expect(rowLabels()).toEqual(labels(todayTime, weekday));
      if (trigger === "focus") {
        ui.focused = false;
        render(<DayList items={items} />);
        expect(ui.appStateListener).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
      }
      if (trigger === "midnight") {
        act(() => vi.advanceTimersByTime(60_000));
      } else {
        // Suspended native timers need not fire before the app returns.
        vi.setSystemTime(new Date(2026, 9, 11, 8));
        act(() => {
          if (trigger === "foreground") ui.appStateListener?.("active");
          else {
            ui.focused = true;
            root.render(<DayList items={items} />);
          }
        });
      }
      expect(rowLabels()).toEqual(labels(formatThreadTime(today), formatThreadTime(sixDaysAgo)));
      expect(formatThreadTime(today)).not.toBe(todayTime);
      expect(formatThreadTime(sixDaysAgo)).not.toBe(weekday);
      expect(vi.getTimerCount()).toBe(1);
      act(() => root.unmount());
      expect(ui.appStateListener).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      root = createRoot(container);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("updates a mounted inbox row when the phone clock changes", () => {
  const date = new Date(2026, 9, 10, 14, 30);
  const bot = {
    id: "helper",
    name: "Helper",
    preview: "",
    updatedAt: date.toISOString(),
  } as MobileBot;
  try {
    setDeviceDateFormatForTests({ region: "US", hourCycle: "h12" });
    render(<List items={[{ type: "bot", bot }]} day={date.getTime()} />);
    expect(rowLabels()).toEqual(["Helper, 2:30 PM, No messages yet"]);
    act(() => setDeviceDateFormatForTests({ region: "US", hourCycle: "h23" }));
    expect(rowLabels()).toEqual(["Helper, 14:30, No messages yet"]);
  } finally {
    act(() => resetI18nForTests());
  }
});

it("keeps a parked bot’s avatar identity separate from its viewport key", () => {
  const bot = { id: "bot-a", name: "Alpha", preview: "" } as MobileBot;
  render(<BotRow bot={bot} parkedRowKey="other:bot-a" day={0} now={0} onPress={action} />);
  expect(ui.avatars).toContain(bot.id);
  expect(container.querySelector("i[data-row]")?.getAttribute("data-row")).toBe("other:bot-a");
});

it("renders saved bot rows without a notification setting", () => {
  // Inboxes saved before notification settings were kept have bots without them.
  const bots = [
    { id: "bot-a", name: "Alpha", preview: "", notifyOnFinish: true },
    { id: "bot-b", name: "Beta", preview: "" },
    { id: "bot-c", name: "Gamma", preview: "", notifyOnFinish: false },
  ] as MobileBot[];
  render(
    bots.map((bot) => (
      <BotRow
        key={bot.id}
        bot={bot}
        day={0}
        now={0}
        onPress={action}
        sections={[]}
        onOrganize={action}
        onEditSection={action}
        onSnooze={action}
      />
    )),
  );
  expect(rowLabels()).toEqual([
    "Alpha, No messages yet",
    "Beta, No messages yet",
    "Gamma, notifications silenced, No messages yet",
  ]);
  expect(Array.from(container.querySelectorAll("button"), (row) => row.textContent)).toEqual([
    "AlphaNo messages yet",
    "BetaNo messages yet",
    "GammaNo messages yet",
  ]);
  const avatars = Array.from(container.querySelectorAll("i[data-row] > b"));
  expect(avatars.map((avatar) => avatar.parentElement?.dataset.row)).toEqual([
    "bot-a",
    "bot-b",
    "bot-c",
  ]);
  expect(avatars.map((avatar) => (avatar as HTMLElement).dataset.muted)).toEqual([
    "false",
    "false",
    "true",
  ]);
  expect(avatars.every((avatar) => (avatar as HTMLElement).dataset.motion === "lazy")).toBe(true);
});

it("says working only while the bot works, and shows nothing beside the time", () => {
  const bots = ["running", "waiting_takeover", "waiting_input", "idle"].map(
    (status) =>
      ({ id: status, name: "Helper", preview: "Hi", status, color: "#8B5CF6" }) as MobileBot,
  );
  render(
    bots.map((bot) => (
      <BotRow
        key={bot.id}
        bot={bot}
        day={0}
        now={0}
        onPress={action}
        sections={[]}
        onOrganize={action}
        onEditSection={action}
        onSnooze={action}
      />
    )),
  );
  // A "Needs you" computer card or an ask card is the state; the row must not claim work.
  expect(rowLabels()).toEqual(["Helper, Working…, Hi", "Helper, Hi", "Helper, Hi", "Helper, Hi"]);
  // The avatar's motion and corner dot are the only working sign; the time stands alone.
  expect(Array.from(container.querySelectorAll("button"), (row) => row.textContent)).toEqual([
    "HelperHi",
    "HelperHi",
    "HelperHi",
    "HelperHi",
  ]);
});

it("says a ghost bot is waiting on you without marking a read chat unread", () => {
  const bot = {
    id: "asks",
    name: "Helper",
    preview: "Hi",
    status: "waiting_input",
    avatarSet: "rakazo",
    color: "#8B5CF6",
  } as MobileBot;
  render(
    <BotRow
      bot={bot}
      day={0}
      now={0}
      onPress={action}
      sections={[]}
      onOrganize={action}
      onEditSection={action}
      onSnooze={action}
    />,
  );
  expect(rowLabels()).toEqual(["Helper, Needs attention, Hi"]);
});

it("ties the pinned tiles' avatars to the pinned row, so they freeze when it scrolls away", () => {
  const bot = { id: "bot-p", name: "Pinned", preview: "", pinned: true } as MobileBot;
  render(<List items={[{ type: "pinned", chats: [{ kind: "bot", bot }] }]} />);
  expect(container.querySelector('[data-row="pinned"] b[data-identity="bot-p"]')).not.toBeNull();
});

it("names an unread pinned tile as unread", () => {
  const bot = { id: "bot-p", name: "Pinned", preview: "", pinned: true, unread: true } as MobileBot;
  render(<List items={[{ type: "pinned", chats: [{ kind: "bot", bot }] }]} />);
  expect(rowLabels()).toEqual(["Pinned, unread"]);
});

it("collapses a section from its heading and keeps the choice for the account", async () => {
  ui.loadCollapsedSections.mockReset().mockResolvedValue(null);
  ui.saveCollapsedSections.mockReset();
  function SectionList({ spaces, me }: { spaces: InboxSpace[]; me: { userId: string } }) {
    const { collapsed, toggleCollapsed, loaded } = useCollapsedSections(me.userId);
    const renderItem = useInboxRenderItem({
      ...callbacks,
      toggleCollapsed,
      day: 0,
      now: 0,
      spaceId,
    });
    // The inbox waits for the saved choice, so a collapsed section never draws open first.
    if (!loaded) return null;
    return spaceInboxItems(spaces, collapsed, spaceId).map((item) =>
      cloneElement(renderItem({ item }), { key: inboxItemKey(item) }),
    );
  }
  const spaceId = "space-1";
  const work = {
    id: "work",
    name: "Work",
    position: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const spaces = [
    {
      id: spaceId,
      name: "Personal",
      isDefault: true,
      hasContent: true,
      botSections: [work],
      groups: [],
      bots: [
        { id: "bot-a", name: "Alpha", preview: "", sectionId: "work" },
        { id: "bot-b", name: "Beta", preview: "", sectionId: "work" },
        { id: "bot-c", name: "Gamma", preview: "", sectionId: null },
      ],
    },
  ] as unknown as InboxSpace[];
  const userOne = { userId: "user-1" };
  const heading = () => container.querySelector("button")!;
  const names = () =>
    Array.from(container.querySelectorAll("b[data-identity]"), (row) =>
      row.getAttribute("data-identity"),
    );
  await act(async () => root.render(<SectionList spaces={spaces} me={userOne} />));
  expect(ui.loadCollapsedSections).toHaveBeenCalledTimes(1);
  expect(heading().getAttribute("aria-label")).toBe("Collapse Work");
  expect(heading().getAttribute("aria-expanded")).toBe("true");
  expect(heading().hasAttribute("data-value")).toBe(false);
  expect(heading().textContent).toBe("Work");
  // Every heading is a full tap target, with or without the section "…" menu beside it.
  expect(heading().dataset.minHeight).toBe("44");
  expect(names()).toEqual(["bot-a", "bot-b", "bot-c"]);

  ui.chevronTargets = [];
  act(() => heading().click());
  expect(heading().getAttribute("aria-label")).toBe("Expand Work");
  expect(heading().getAttribute("aria-expanded")).toBe("false");
  expect(heading().getAttribute("data-value")).toBe("2");
  expect(heading().textContent).toBe("Work2");
  // The chevron turns back to point right.
  expect(ui.chevronTargets).toEqual([0]);
  expect(names()).toEqual(["bot-c"]);
  expect(ui.saveCollapsedSections).toHaveBeenLastCalledWith(
    "user-1",
    new Set(["space-1:section:work"]),
  );

  act(() => heading().click());
  expect(heading().getAttribute("aria-label")).toBe("Collapse Work");
  expect(names()).toEqual(["bot-a", "bot-b", "bot-c"]);
  expect(ui.saveCollapsedSections).toHaveBeenLastCalledWith("user-1", new Set());

  // Quick taps save once per committed state, the final one last.
  act(() => {
    heading().click();
    heading().click();
    heading().click();
  });
  expect(heading().getAttribute("aria-label")).toBe("Expand Work");
  expect(ui.saveCollapsedSections).toHaveBeenLastCalledWith(
    "user-1",
    new Set(["space-1:section:work"]),
  );
  act(() => root.unmount());

  // A relaunch draws the account's collapsed sections folded from the first frame.
  ui.loadCollapsedSections.mockResolvedValueOnce({
    userId: "user-1",
    keys: new Set(["space-1:section:work"]),
  });
  ui.avatars = [];
  ui.chevronStarts = [];
  root = createRoot(container);
  await act(async () => root.render(<SectionList spaces={spaces} me={userOne} />));
  expect(heading().getAttribute("aria-label")).toBe("Expand Work");
  expect(names()).toEqual(["bot-c"]);
  expect(ui.avatars).not.toContain("bot-a");
  // Work's chevron mounts pointing right (no fold animation); Unassigned's mounts turned down.
  expect(ui.chevronStarts.slice(0, 2)).toEqual([0, 90]);

  // Another account on this device starts expanded; the saved account keeps its choice.
  render(<SectionList spaces={spaces} me={{ userId: "user-2" }} />);
  expect(names()).toEqual(["bot-a", "bot-b", "bot-c"]);
  render(<SectionList spaces={spaces} me={userOne} />);
  expect(names()).toEqual(["bot-c"]);
});

it("waits for a saved or live inbox before publishing a remounted session's search roster", () => {
  const publish = ui.setSearchInbox.mockReset();
  function PublishRoster({ me, inboxSpaces }: { me: object | null; inboxSpaces: InboxSpace[] }) {
    useInboxView(inboxSpaces, me !== null, null);
    return null;
  }
  const me = { spaceId: "space-a" };
  const loaded = [
    { id: "space-a", bots: [{ id: "bot-a" }], groups: [] },
  ] as unknown as InboxSpace[];
  render(<PublishRoster key="session-1" me={null} inboxSpaces={[]} />);
  expect(publish).not.toHaveBeenCalled();
  // Either a verified saved inbox or the first live response supplies me and the roster.
  render(<PublishRoster key="session-1" me={me} inboxSpaces={loaded} />);
  expect(publish).toHaveBeenLastCalledWith(loaded);
  publish.mockClear();
  // HomeSession remounts Home for the new generation, even behind an unfocused route.
  render(<PublishRoster key="session-2" me={null} inboxSpaces={[]} />);
  expect(publish).not.toHaveBeenCalled();
  render(<PublishRoster key="session-2" me={me} inboxSpaces={loaded} />);
  expect(publish).toHaveBeenCalledExactlyOnceWith(loaded);
  // A loaded inbox may legitimately become empty; only the initial placeholder is skipped.
  render(<PublishRoster key="session-2" me={me} inboxSpaces={[]} />);
  expect(publish).toHaveBeenLastCalledWith([]);
});

it("keeps blank and typed search results across organizations while the inbox is filtered", () => {
  const roster = ["active", "other"].map((id) => ({
    id,
    name: id,
    inboxOrganization: { id, name: id },
    isDefault: true,
    hasContent: true,
    bots: [{ id, spaceId: id, name: `Helper ${id}`, preview: "" } as MobileBot],
    groups: [],
    botSections: [],
  }));
  function FilteredInbox() {
    const view = useInboxView(roster, true, "other");
    return <span>{view.spaces.map((space) => space.id).join()}</span>;
  }
  render(<FilteredInbox />);
  expect(container.textContent).toBe("other");
  const published = ui.setSearchInbox.mock.lastCall![0];
  for (const query of ["", "Helper"]) {
    expect(searchSheetRows(published, query, []).map((row) => row.spaceId)).toEqual([
      "active",
      "other",
    ]);
  }
});

it("opens bots in each space in share mode without swipe actions or long-press menus", () => {
  const bots = ["current", "other"].map((space) => ({
    id: `bot-${space}`,
    spaceId: `space-${space}`,
    name: `Bot ${space}`,
    preview: "",
  }));
  const openBot = vi.fn();
  render(
    <List
      items={bots.map((bot) => ({ type: "bot", bot }) as InboxItem)}
      options={{ sharing: true, openBot }}
    />,
  );
  const rows = Array.from(container.querySelectorAll("button"));
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.dataset.longPress).toBeUndefined();
    act(() => row.click());
  }
  expect(openBot.mock.calls).toEqual(bots.map((bot) => [bot]));
  expect(ui.swipeRows).toEqual([]);
  expect(ui.rowMenus).toEqual([]);
});

it("gives chats in every space the long-press menu, with their own space's sections", () => {
  const chat = (id: string, spaceId: string) => ({
    id,
    spaceId,
    name: id,
    preview: "",
    members: [],
  });
  const items = [
    { type: "bot", bot: chat("current-bot", "space-current") },
    { type: "group", group: chat("current-group", "space-current") },
    { type: "bot", bot: chat("other-bot", "space-other") },
    { type: "group", group: chat("other-group", "space-other") },
  ] as unknown as InboxItem[];
  const section = (id: string) => ({ id, name: id, position: 0, createdAt: "", updatedAt: "" });
  render(
    <List
      items={items}
      spaceId="space-current"
      options={{
        spaces: [
          { id: "space-current", botSections: [section("current-section")] },
          { id: "space-other", botSections: [section("other-section")] },
        ],
      }}
    />,
  );
  expect(ui.swipeRows).toEqual([
    "bot:current-bot current-section",
    "group:current-group current-section",
    "bot:other-bot other-section",
    "group:other-group other-section",
  ]);
  // A long press opens the menu and never the chat.
  const rows = Array.from(container.querySelectorAll("button"));
  expect(rows).toHaveLength(4);
  for (const row of rows) expect(row.dataset.longPress).toBe("true");
});

it("offers every space heading's Members and Settings, and Delete only where the member may delete it", () => {
  const confirmDeleteSpace = vi.fn();
  ui.push.mockReset();
  const heading = (id: string, name: string, canDelete: boolean) =>
    ({
      type: "heading",
      key: id,
      title: name,
      space: { id, name, isDefault: !canDelete, canDelete, bots: [], groups: [], botSections: [] },
    }) as unknown as InboxItem;
  render(
    <List
      items={[heading("space-home", "Home", false), heading("space-work", "Work", true)]}
      spaceId="space-home"
      options={{ confirmDeleteSpace }}
    />,
  );
  expect(ui.rowMenus.map((menu) => menu.actions.map((entry) => entry.id))).toEqual([
    ["new-bot", "members", "settings"],
    ["new-bot", "members", "settings", "delete"],
  ]);
  act(() => ui.rowMenus[1]!.onAction("members"));
  expect(ui.push).toHaveBeenLastCalledWith({
    pathname: "/space-members",
    params: { spaceId: "space-work", name: "Work" },
  });
  // Settings open the Space's own page, which edits that Space even when another is selected.
  act(() => ui.rowMenus[1]!.onAction("settings"));
  expect(ui.push).toHaveBeenCalledWith({
    pathname: "/space",
    params: { spaceId: "space-work", name: "Work" },
  });
  act(() => ui.rowMenus[1]!.onAction("delete"));
  expect(confirmDeleteSpace).toHaveBeenCalledWith(expect.objectContaining({ id: "space-work" }));
});

it("offers a Space's move actions between Settings and Delete, disabled at the ends or while busy", () => {
  const moveSpace = vi.fn();
  const heading = (id: string, above?: string, below?: string) =>
    ({
      type: "heading",
      key: id,
      title: id,
      space: {
        id,
        name: id,
        isDefault: false,
        canDelete: true,
        bots: [],
        groups: [],
        botSections: [],
      },
      ...(above ? { spaceAboveId: above } : {}),
      ...(below ? { spaceBelowId: below } : {}),
    }) as unknown as InboxItem;
  const items = [
    heading("top", undefined, "middle"),
    heading("middle", "top", "bottom"),
    heading("bottom", "middle"),
  ];
  render(<List items={items} spaceId="top" options={{ moveSpace }} />);
  expect(ui.rowMenus.map((menu) => menu.actions.map((entry) => entry.id))).toEqual([
    ["new-bot", "members", "settings", "move-up", "move-down", "delete"],
    ["new-bot", "members", "settings", "move-up", "move-down", "delete"],
    ["new-bot", "members", "settings", "move-up", "move-down", "delete"],
  ]);
  const move = (menu: NativeRowMenu, id: string) => menu.actions.find((entry) => entry.id === id);
  expect(
    ui.rowMenus.map((menu) => [move(menu, "move-up")?.disabled, move(menu, "move-down")?.disabled]),
  ).toEqual([
    [true, false],
    [false, false],
    [false, true],
  ]);
  act(() => ui.rowMenus[1]!.onAction("move-up"));
  expect(moveSpace).toHaveBeenLastCalledWith("middle", "top");
  act(() => ui.rowMenus[1]!.onAction("move-down"));
  expect(moveSpace).toHaveBeenLastCalledWith("middle", "bottom");

  for (const blocked of [
    { moveSpace: undefined },
    { spaceBusy: true },
    { spaceRecoveryId: "top" },
  ]) {
    ui.rowMenus = [];
    render(<List items={[items[1]!]} spaceId="top" options={{ moveSpace, ...blocked }} />);
    expect(
      ui.rowMenus.map((menu) => [
        move(menu, "move-up")?.disabled,
        move(menu, "move-down")?.disabled,
      ]),
    ).toEqual([[true, true]]);
  }

  ui.rowMenus = [];
  render(<List items={[heading("only")]} spaceId="top" options={{ moveSpace }} />);
  expect(ui.rowMenus.map((menu) => menu.actions.map((entry) => entry.id))).toEqual([
    ["new-bot", "members", "settings", "delete"],
  ]);
});

it("creates a bot in the heading's own space, and not while a space switch or recovery is under way", () => {
  const createBotInSpace = vi.fn();
  const heading = (id: string, name: string) =>
    ({
      type: "heading",
      key: id,
      title: name,
      space: { id, name, isDefault: false, canDelete: true, bots: [], groups: [], botSections: [] },
    }) as unknown as InboxItem;
  const items = [heading("space-home", "Home"), heading("space-work", "Work")];
  render(<List items={items} spaceId="space-home" options={{ createBotInSpace }} />);
  const newBot = (menu: NativeRowMenu) => menu.actions.find((entry) => entry.id === "new-bot");
  expect(ui.rowMenus.map((menu) => newBot(menu))).toEqual([
    expect.objectContaining({ title: "New bot", disabled: false }),
    expect.objectContaining({ title: "New bot", disabled: false }),
  ]);
  // A heading of a space that is not selected still makes the bot in that space.
  act(() => ui.rowMenus[1]!.onAction("new-bot"));
  expect(createBotInSpace).toHaveBeenCalledWith("space-work");
  for (const options of [{ spaceBusy: true }, { spaceRecoveryId: "space-home" }]) {
    ui.rowMenus = [];
    render(<List items={items} spaceId="space-home" options={{ createBotInSpace, ...options }} />);
    expect(ui.rowMenus.map((menu) => newBot(menu)?.disabled)).toEqual([true, true]);
  }
});

it("sends every request of a bot's creation through the caller's save", async () => {
  const bot = { id: "bot-new", name: "New Bot", spaceId: "space-work" };
  const sent: string[] = [];
  const send: SaveSend = (proc, input) => {
    sent.push(proc);
    return ui.rpc(proc, input);
  };
  ui.rpc
    .mockReset()
    .mockImplementation(async (method: string) => (method === "bots/create" ? bot : []));
  ui.searchInboxSession.mockReset().mockReturnValue({ generation: 7, apiBase: "http://api.test" });
  ui.addToSearchInbox.mockReset();
  await createInboxBot({
    input: { name: "Scout" },
    openChat: vi.fn(),
    send,
    spaceId: "space-work",
  });
  await vi.waitFor(() => expect(scheduleFocusPrompt).toHaveBeenLastCalledWith(bot.id, true, send));
  expect(sent).toEqual(["bots/list", "me", "bots/create", "onboarding/start"]);
  expect(ui.rpc).toHaveBeenCalledTimes(sent.length);
});

it.each(["session", "space"])(
  "abandons pinned creation if the %s changes while listing bots",
  async (change) => {
    let listing: Deferred<unknown[]> | undefined;
    ui.rpc.mockReset().mockImplementation(async (method: string) => {
      if (method !== "bots/list") return {};
      listing = deferred();
      return listing.promise;
    });
    const openChat = vi.fn();
    const creating = createInboxBot({
      input: { name: "Scout" },
      openChat,
      send: sendTo("space-work"),
      spaceId: "space-work",
    });
    await vi.waitFor(() => expect(listing).toBeDefined());
    if (change === "session") ui.sameSession = false;
    else ui.spaceSeq += 2;
    listing!.resolve([]);
    await creating;
    ui.sameSession = true;
    expect(ui.rpc.mock.calls.map(([method]) => method)).not.toContain("bots/create");
    expect(openChat).not.toHaveBeenCalled();
  },
);

it("does not open a created bot after its account or server changes", async () => {
  let creation: Deferred<{ id: string; name: string }> | undefined;
  ui.rpc.mockReset().mockImplementation(async (method: string) => {
    if (method !== "bots/create") return [{ id: "bot-existing" }];
    creation = deferred();
    return creation.promise;
  });
  const openChat = vi.fn();
  const creating = createInboxBot({
    input: { name: "Scout" },
    openChat,
    send: sendTo("space-work"),
    spaceId: "space-work",
  });
  await vi.waitFor(() => expect(creation).toBeDefined());
  ui.sameSession = false;
  creation!.resolve({ id: "bot-new", name: "New Bot" });
  await creating;
  ui.sameSession = true;
  expect(openChat).not.toHaveBeenCalled();
});

it("opens a heading-created bot in its space after the selection changes during creation", async () => {
  const bot = { id: "bot-new", name: "New Bot", spaceId: "space-work" };
  let creation: Deferred<typeof bot> | undefined;
  ui.rpc.mockReset().mockImplementation(async (method: string) => {
    if (method === "bots/create") {
      creation = deferred();
      return creation.promise;
    }
    return method === "bots/list" ? [{ id: "bot-existing" }] : {};
  });
  const openChat = vi.fn();
  const creating = createInboxBot({
    input: { name: "Scout" },
    openChat,
    send: sendTo("space-work"),
    spaceId: "space-work",
  });
  await vi.waitFor(() => expect(creation).toBeDefined());
  ui.spaceId = "space-other";
  ui.spaceSeq++;
  creation!.resolve(bot);
  await creating;
  expect(openChat).toHaveBeenCalledWith({
    pathname: "/thread",
    params: { botId: bot.id, name: bot.name, spaceId: "space-work" },
  });
});

it.each([true, false])(
  "opens the chosen space's effective model settings (override: %s)",
  async (override) => {
    ui.alert.mockReset();
    ui.push.mockReset();
    ui.rpc.mockReset().mockImplementation(async (method: string) => {
      if (method === "me") return { needsModel: true };
      if (method === "spaceSettings/overrides") return override ? ["models"] : [];
      return [];
    });
    const openChat = vi.fn();
    await createInboxBot({
      input: { name: "Scout" },
      openChat,
      send: sendTo("space-work"),
      spaceId: "space-work",
    });
    expect(ui.rpc).toHaveBeenCalledWith("spaceSettings/overrides", undefined, {
      requestContext: { headers: { "x-rakazo-space-id": "space-work" } },
    });
    const buttons = ui.alert.mock.lastCall?.[2] as { text: string; onPress?: () => void }[];
    buttons.find((button) => button.text === "Add model")?.onPress?.();
    expect(ui.push).toHaveBeenCalledWith(
      override
        ? { pathname: "/(settings)/models", params: { spaceId: "space-work" } }
        : "/(settings)/models",
    );
    expect(ui.rpc.mock.calls.map(([method]) => method)).not.toContain("bots/create");
    expect(openChat).not.toHaveBeenCalled();
  },
);

it("asks for a model instead of making the first bot when the account has none", async () => {
  let me: Promise<unknown> = Promise.resolve({ needsModel: true });
  let bots: unknown[] = [];
  ui.push.mockReset();
  ui.alert.mockReset();
  ui.rpc.mockReset().mockImplementation(async (method: string) => {
    if (method === "me") return me;
    return method === "bots/list" ? bots : { id: "bot-new", name: "New Bot" };
  });
  const openChat = vi.fn();
  const create = () => createInboxBot({ input: { name: "Scout" }, openChat, send: sendTo() });
  const buttons = () =>
    ui.alert.mock.lastCall?.[2] as { text: string; onPress?: () => void }[] | undefined;
  const select = (spaceId: string) => {
    ui.spaceId = spaceId;
    ui.spaceSeq++;
  };

  await create();
  expect(ui.alert).toHaveBeenCalledWith("Add an AI model to keep chatting", undefined, [
    expect.objectContaining({ text: "Not Now" }),
    expect.objectContaining({ text: "Add model" }),
  ]);
  buttons()?.[0]?.onPress?.();
  expect(ui.push).not.toHaveBeenCalled();
  buttons()?.[1]?.onPress?.();
  expect(ui.push).toHaveBeenCalledWith("/(settings)/models");
  expect(ui.rpc).not.toHaveBeenCalledWith("bots/create", expect.anything(), undefined);
  expect(openChat).not.toHaveBeenCalled();

  // A read that lands after a switch of account or Space neither asks nor creates there.
  ui.alert.mockReset();
  const answers = [
    () => Promise.resolve({ needsModel: true }),
    () => Promise.resolve({ needsModel: false }),
    () => Promise.reject(new Error("down")),
  ];
  for (const answer of answers) {
    const leaves = [
      () => (ui.sameSession = false),
      () => select("space-b"),
      // A fallback after the Space is deleted elsewhere changes it without a selection.
      () => (ui.spaceId = "space-c"),
      // Back in A, the answer may still be B's: each read follows the Space selected when sent.
      () => {
        select("space-b");
        select("space-a");
      },
    ];
    for (const leave of leaves) {
      const land = deferred();
      me = land.promise.then(answer);
      const moved = create();
      leave();
      land.resolve();
      await moved;
      ui.sameSession = true;
      select("space-a");
    }
  }
  expect(ui.alert).not.toHaveBeenCalled();
  expect(ui.rpc).not.toHaveBeenCalledWith("bots/create", expect.anything(), undefined);
  expect(openChat).not.toHaveBeenCalled();

  // Once a model is connected, or when `me` can't be read, Create makes the bot as before.
  for (const answer of [
    Promise.resolve({ needsModel: false }),
    Promise.reject(new Error("down")),
  ]) {
    me = answer;
    ui.rpc.mockClear();
    openChat.mockClear();
    await create();
    expect(ui.rpc).toHaveBeenCalledWith("bots/create", expect.anything(), undefined);
    expect(openChat).toHaveBeenCalledTimes(1);
  }

  // A list that fails isn't known to be empty, so Create makes the bot without asking.
  me = Promise.resolve({ needsModel: true });
  ui.rpc.mockClear();
  openChat.mockClear();
  const listed = ui.rpc.getMockImplementation();
  ui.rpc.mockImplementation(async (method: string, ...rest: unknown[]) =>
    method === "bots/list" ? Promise.reject(new Error("down")) : listed?.(method, ...rest),
  );
  await create();
  ui.rpc.mockImplementation(listed!);
  expect(ui.rpc).not.toHaveBeenCalledWith("me", undefined, undefined);
  expect(ui.alert).not.toHaveBeenCalled();
  expect(ui.rpc).toHaveBeenCalledWith("bots/create", expect.anything(), undefined);
  expect(openChat).toHaveBeenCalledTimes(1);

  // A later bot opens its chat, where the missing-model send error offers Add model.
  bots = [{ id: "bot-1" }];
  ui.rpc.mockClear();
  await create();
  expect(ui.rpc).toHaveBeenCalledWith("bots/create", expect.anything(), undefined);
  expect(ui.alert).not.toHaveBeenCalled();
  // Nor is a later bot made in the Space switched to while the list loaded.
  ui.rpc.mockClear();
  const moved = create();
  select("space-b");
  await moved;
  select("space-a");
  expect(ui.rpc).not.toHaveBeenCalledWith("bots/create", expect.anything(), undefined);
});

it("adds a bot made from the inbox's Create menu to the inbox roster before opening its chat", async () => {
  const bot = { id: "bot-new", name: "New Bot", spaceId: "space-a" };
  const askedIn = { generation: 7, apiBase: "http://api.test" };
  const calls: string[] = [];
  ui.rpc.mockReset().mockImplementation(async (method: string) => {
    calls.push(method);
    // A server that predates `needsModel` leaves it out of `me`.
    if (method === "me") return {};
    return method === "bots/create" ? bot : [];
  });
  ui.searchInboxSession.mockReset().mockImplementation(() => {
    calls.push("session");
    return askedIn;
  });
  ui.addToSearchInbox
    .mockReset()
    .mockImplementation((item: unknown, session: unknown) =>
      calls.push(`roster ${JSON.stringify(item)} ${JSON.stringify(session)}`),
    );
  await createInboxBot({
    send: sendTo(),
    input: { name: "Scout" },
    openChat: (destination) => calls.push(`open ${JSON.stringify(destination)}`),
  });
  // The server gives the bot the account's set, so the inbox sends none.
  expect(ui.rpc).toHaveBeenCalledWith(
    "bots/create",
    expect.not.objectContaining({ avatarSet: expect.anything() }),
    undefined,
  );
  expect(ui.rpc).toHaveBeenCalledWith(
    "bots/create",
    expect.objectContaining({ name: "Scout" }),
    undefined,
  );
  // The session is taken before the requests, so a bot that lands after a switch is dropped.
  expect(calls.slice(0, 8)).toEqual([
    "session",
    "bots/list",
    "me",
    "session",
    "bots/create",
    "session",
    `roster ${JSON.stringify({ kind: "bot", bot })} ${JSON.stringify(askedIn)}`,
    `open ${JSON.stringify({ pathname: "/thread", params: { botId: bot.id, name: bot.name } })}`,
  ]);
  expect(ui.hapticSuccess).toHaveBeenCalledOnce();
});

it("asks for a model as the New bot screen opens, only for a first bot without one", async () => {
  ui.searchInboxSession.mockReturnValue({ generation: 7, apiBase: "http://api.test" });
  ui.alert.mockReset();
  let bots: unknown[] = [];
  ui.rpc.mockReset().mockImplementation(async (method: string) => {
    if (method === "me") return { needsModel: true };
    if (method === "bots/create") return { id: "bot-new", name: "Scout" };
    return method === "bots/list" ? bots : [];
  });
  expect(await askForModelBeforeFirstBot(undefined, () => true)).toBe(true);
  expect(ui.alert).toHaveBeenCalledOnce();
  bots = [{ id: "bot-existing" }];
  expect(await askForModelBeforeFirstBot(undefined, () => true)).toBe(false);
  expect(
    await createInboxBot({ input: { name: "Scout" }, openChat: vi.fn(), send: sendTo() }),
  ).toBe("created");
  bots = [];
  expect(
    await createInboxBot({ input: { name: "Scout" }, openChat: vi.fn(), send: sendTo() }),
  ).toBe("needsModel");
  expect(ui.rpc.mock.calls.filter(([method]) => method === "bots/create")).toHaveLength(1);
});

it("does not ask for a model after the space changes during the opening check", async () => {
  ui.searchInboxSession.mockReturnValue({ generation: 7, apiBase: "http://api.test" });
  ui.alert.mockReset();
  ui.rpc.mockReset().mockImplementation(async (method: string) => {
    if (method === "bots/list") {
      ui.spaceSeq++;
      return [];
    }
    return method === "me" ? { needsModel: true } : [];
  });
  expect(await askForModelBeforeFirstBot("space-work", () => true)).toBe(false);
  expect(ui.alert).not.toHaveBeenCalled();
});

it("does not ask for a model once the New bot screen has closed", async () => {
  ui.searchInboxSession.mockReturnValue({ generation: 7, apiBase: "http://api.test" });
  ui.alert.mockReset();
  ui.rpc
    .mockReset()
    .mockImplementation(async (method: string) => (method === "me" ? { needsModel: true } : []));
  expect(await askForModelBeforeFirstBot(undefined, () => false)).toBe(false);
  expect(ui.alert).not.toHaveBeenCalled();
});

it("tells the inbox to reload once the bot exists", async () => {
  ui.searchInboxSession.mockReturnValue({ generation: 7, apiBase: "http://api.test" });
  ui.rpc
    .mockReset()
    .mockImplementation(async (method: string) =>
      method === "bots/create" ? { id: "bot-new", name: "Scout" } : [{ id: "bot-existing" }],
    );
  const changed = vi.fn();
  const stop = onInboxChanged(changed);
  await createInboxBot({ input: { name: "Scout" }, openChat: vi.fn(), send: sendTo() });
  stop();
  expect(changed).toHaveBeenCalledOnce();
});

it("does not confirm a failed inbox bot creation with success feedback", async () => {
  ui.searchInboxSession.mockReturnValue({ generation: 7, apiBase: "http://api.test" });
  ui.rpc.mockReset().mockImplementation(async (method: string) => {
    if (method === "bots/create") throw new Error("Creation failed");
    return [];
  });
  await expect(
    createInboxBot({ input: { name: "Scout" }, openChat: vi.fn(), send: sendTo() }),
  ).rejects.toThrow("Creation failed");
  expect(ui.hapticSuccess).not.toHaveBeenCalled();
});

it.each([
  { generation: 8, apiBase: "http://api.test" },
  { generation: 7, apiBase: "http://other.test" },
])("does not confirm an inbox bot created in an obsolete session: %j", async (current) => {
  const askedIn = { generation: 7, apiBase: "http://api.test" };
  ui.searchInboxSession.mockReset().mockReturnValue(askedIn);
  let finish!: Deferred<{ id: string; name: string }>;
  ui.rpc.mockReset().mockImplementation(async (method: string) => {
    if (method !== "bots/create") return [];
    finish = deferred<{ id: string; name: string }>();
    return finish.promise;
  });
  const creating = createInboxBot({ input: { name: "Scout" }, openChat: vi.fn(), send: sendTo() });
  await vi.waitFor(() =>
    expect(ui.rpc).toHaveBeenCalledWith("bots/create", expect.anything(), undefined),
  );
  ui.searchInboxSession.mockReturnValue(current);
  finish.resolve({ id: "bot-new", name: "New Bot" });
  await creating;
  expect(ui.hapticSuccess).not.toHaveBeenCalled();
});

it("lets screen readers reach a heading's long-press menu through the heading", () => {
  const deleteSection = vi.fn();
  const promptRenameSection = vi.fn();
  const confirmDeleteSpace = vi.fn();
  render(
    <List
      items={[
        {
          type: "heading",
          key: "space-work",
          title: "Work",
          space: {
            id: "space-work",
            name: "Work",
            isDefault: false,
            canDelete: true,
            bots: [],
            groups: [],
            botSections: [],
          },
        } as unknown as InboxItem,
        { type: "heading", key: "section:s1", title: "Ideas", sectionId: "s1" } as InboxItem,
      ]}
      spaceId="space-home"
      options={{ deleteSection, promptRenameSection, confirmDeleteSpace }}
    />,
  );
  const space = container.querySelector<HTMLElement>('button[aria-label="Work"]')!;
  // A disabled item is left out; here none is.
  expect(space.dataset.actions).toBe("new-bot members settings delete");
  const section = container.querySelector<HTMLElement>('button[aria-label="Collapse Ideas"]')!;
  // Rename comes first, as in the chat rows' menu.
  expect(section.dataset.actions).toBe("rename delete");
  act(() => ui.a11yActions.get("Collapse Ideas")!({ nativeEvent: { actionName: "rename" } }));
  expect(promptRenameSection).toHaveBeenCalledWith({ id: "s1", name: "Ideas" }, "space-home");
  expect(deleteSection).not.toHaveBeenCalled();
  act(() => ui.a11yActions.get("Collapse Ideas")!({ nativeEvent: { actionName: "delete" } }));
  expect(deleteSection).toHaveBeenCalledWith({ id: "s1", name: "Ideas" });
  act(() => ui.a11yActions.get("Work")!({ nativeEvent: { actionName: "delete" } }));
  expect(confirmDeleteSpace).toHaveBeenCalledWith(expect.objectContaining({ id: "space-work" }));
});

it("folds a Space from the chevron while its name still selects it", () => {
  const chooseInboxSpace = vi.fn();
  const toggleCollapsed = vi.fn();
  const heading = (collapsed?: boolean) =>
    ({
      type: "heading",
      key: "space-work",
      title: "Work",
      ...(collapsed === undefined ? {} : { collapsed, count: 3 }),
      space: {
        id: "space-work",
        name: "Work",
        isDefault: false,
        canDelete: true,
        bots: [],
        groups: [],
        botSections: [],
      },
    }) as unknown as InboxItem;
  render(
    <List
      items={[heading(undefined)]}
      spaceId="space-home"
      options={{ chooseInboxSpace, toggleCollapsed }}
    />,
  );
  // A Space with no rows beneath its heading renders no fold chevron.
  expect(rowLabels()).toEqual(["Work"]);
  render(
    <List
      items={[heading(false)]}
      spaceId="space-home"
      options={{ chooseInboxSpace, toggleCollapsed }}
    />,
  );
  expect(rowLabels()).toEqual(["Work", "Collapse Work"]);
  act(() => container.querySelector<HTMLElement>('button[aria-label="Work"]')!.click());
  expect(chooseInboxSpace).toHaveBeenCalledExactlyOnceWith("space-work");
  const fold = () => container.querySelector<HTMLElement>('button[aria-label$=" Work"]')!;
  expect(fold().dataset.minHeight).toBe("44");
  // The iOS menu's hold covers both controls; lifting after it neither selects nor folds.
  for (const control of container.querySelectorAll<HTMLElement>("button"))
    expect(control.dataset.longPress).toBe("true");
  act(() => fold().click());
  expect(toggleCollapsed).toHaveBeenCalledExactlyOnceWith("space:space-work");
  expect(chooseInboxSpace).toHaveBeenCalledOnce();

  render(
    <List
      items={[heading(true)]}
      spaceId="space-home"
      options={{ chooseInboxSpace, toggleCollapsed }}
    />,
  );
  expect(fold().getAttribute("aria-label")).toBe("Expand Work");
  expect(fold().getAttribute("aria-expanded")).toBe("false");
  expect(fold().textContent).toBe("3");
});

it("reads a Space with guests as shared with guests", () => {
  const heading = (name: string, hasGuests: boolean) =>
    ({
      type: "heading",
      key: name,
      title: name,
      space: {
        id: name,
        name,
        isDefault: false,
        canDelete: false,
        hasGuests,
        bots: [],
        groups: [],
        botSections: [],
      },
    }) as unknown as InboxItem;
  render(<List items={[heading("Clients", true), heading("Work", false)]} spaceId="Work" />);
  expect(
    container.querySelector('button[aria-label="Clients, Shared with guests"]'),
  ).not.toBeNull();
  expect(container.querySelector('button[aria-label="Work"]')).not.toBeNull();
});

it("collapses and reorders an account from its heading and long-press menu", () => {
  const onToggle = vi.fn();
  const onMoveUp = vi.fn();
  const onMoveDown = vi.fn();
  render(
    <AccountHeading
      title={{ server: "home.example.com", email: undefined }}
      collapsed={false}
      canMoveUp
      canMoveDown={false}
      onToggle={onToggle}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      appearance="light"
    />,
  );
  const heading = container.querySelector<HTMLElement>("button")!;
  expect(heading.getAttribute("aria-label")).toBe("Collapse home.example.com");
  expect(heading.getAttribute("aria-expanded")).toBe("true");
  expect(heading.dataset.minHeight).toBe("44");
  expect(heading.dataset.longPress).toBe("true");
  expect(ui.rowMenus.at(-1)?.actions.map((action) => action.id)).toEqual(["toggle", "move-up"]);

  act(() => heading.click());
  expect(onToggle).toHaveBeenCalledTimes(1);

  act(() => ui.rowMenus.at(-1)?.onAction("move-up"));
  expect(onMoveUp).toHaveBeenCalledTimes(1);
  expect(onMoveDown).not.toHaveBeenCalled();

  render(
    <AccountHeading
      title={{ server: "Rakazo", email: "me@example.com" }}
      collapsed
      count={4}
      canMoveUp={false}
      canMoveDown
      onToggle={onToggle}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      appearance="light"
    />,
  );
  const collapsedHeading = container.querySelector<HTMLElement>("button")!;
  expect(collapsedHeading.getAttribute("aria-label")).toBe("Expand Rakazo me@example.com");
  expect(collapsedHeading.getAttribute("aria-expanded")).toBe("false");
  expect(collapsedHeading.dataset.value).toBe("4");
  expect(ui.rowMenus.at(-1)?.actions.map((action) => action.id)).toEqual(["toggle", "move-down"]);

  act(() => ui.rowMenus.at(-1)?.onAction("toggle"));
  expect(onToggle).toHaveBeenCalledTimes(2);
  act(() => ui.rowMenus.at(-1)?.onAction("move-down"));
  expect(onMoveDown).toHaveBeenCalledTimes(1);
});

it("renders parked pinned avatars and rows with isolated avatar activity, no active selection leak, and full swipe/menu actions", () => {
  const parkedAccount = {
    apiBase: "https://server-b.example.com",
    userId: "user-b",
    email: "bob@example.com",
    headers: {},
    leftAt: 1000,
  };
  const pinnedBot = {
    id: "shared-id",
    name: "Parked Pinned",
    preview: "",
    pinned: true,
    status: "running",
    unread: false,
  } as MobileBot;
  const recentBot = {
    id: "shared-id",
    name: "Parked Recent",
    preview: "",
    pinned: false,
    status: "idle",
    unread: false,
  } as MobileBot;
  const sections = [{ id: "sec-b", name: "Work", position: 0, createdAt: "", updatedAt: "" }];
  const onAction = vi.fn();
  const onOrganize = vi.fn();
  const onEditSection = vi.fn();
  const onSnooze = vi.fn();

  render(
    <SelectedChatContext.Provider value="shared-id">
      <AccountPinnedRow
        item={{
          type: "accountPinned",
          key: 'accountPinned:["https://server-b.example.com","user-b"]',
          account: parkedAccount,
          chats: [{ kind: "bot", bot: pinnedBot }],
          spaceId: "space-b",
          sections,
        }}
        onOpenBot={action}
        onOpenGroup={action}
        onAction={onAction}
        onOrganize={onOrganize}
        onEditSection={onEditSection}
        onSnooze={onSnooze}
      />
      <AccountChatRow
        item={{
          type: "accountChat",
          key: '["https://server-b.example.com","user-b"]:shared-id',
          account: parkedAccount,
          chat: { type: "bot", bot: recentBot },
          spaceId: "space-b",
          sections,
        }}
        day={0}
        now={0}
        onPress={action}
        onAction={onAction}
        onOrganize={onOrganize}
        onEditSection={onEditSection}
        onSnooze={onSnooze}
      />
    </SelectedChatContext.Provider>,
  );

  // Parked pinned and row avatars get explicit status-derived activity instead of active account live activity.
  const avatars = Array.from(container.querySelectorAll<HTMLElement>("b[data-identity]"));
  expect(avatars.map((el) => [el.dataset.identity, el.dataset.activity])).toEqual([
    ["shared-id", "working"],
    ["shared-id", "idle"],
  ]);
  // Parked row uses a collision-free rowKey and the full swipe host with its own space sections.
  expect(ui.swipeRows).toEqual(['["https://server-b.example.com","user-b"]:shared-id sec-b']);
  // Screen-reader actions expose the full action set (unread, archive, pin/unpin) identically to active rows.
  const pinnedButton = container.querySelector<HTMLElement>('button[aria-label="Parked Pinned"]')!;
  expect(pinnedButton.dataset.actions).toBe("unread archive unpin");
  const recentButton = container.querySelector<HTMLElement>(
    'button[aria-label="Parked Recent, No messages yet"]',
  )!;
  expect(recentButton.dataset.actions).toBe("unread archive pin");

  act(() => ui.a11yActions.get("Parked Pinned")?.({ nativeEvent: { actionName: "unpin" } }));
  act(() =>
    ui.a11yActions.get("Parked Recent, No messages yet")?.({
      nativeEvent: { actionName: "archive" },
    }),
  );
  expect(onAction).toHaveBeenNthCalledWith(1, "bot", pinnedBot, "unpin");
  expect(onAction).toHaveBeenNthCalledWith(2, "bot", recentBot, "archive");
});
