// @vitest-environment ctrl-dom

vi.mock("../../api/session", () => ({
  currentSessionGeneration: () => 0,
  currentSessionAccountGeneration: () => 0,
}));

import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { notifyManager } from "@tanstack/react-query";
import type { CSSProperties, ReactNode } from "react";
import { act, useEffect, useMemo } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import GroupSettingsScreen from "../../../app/group-settings";
import { useBotProfileActions } from "../../../components/bots/bot-profile-menu";
import { InboxListFooter } from "../../../components/inbox/inbox-render-item";
import { ArchivedChatsRow, CompactRowsContext } from "../../../components/inbox/inbox-rows";
import { createInboxStyles } from "../../../components/inbox/inbox-styles";
import { notifyArchivedChatsChanged, onArchivedChatsChanged } from "./archived-chats";
import { useArchivedCount } from "./use-archived-count";

type AlertButton = { text: string; onPress?: () => void };
const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  alert: vi.fn(),
  removeFromSearchInbox: vi.fn(),
  addToSearchInbox: vi.fn(),
  getCurrentRoute: vi.fn(),
  isFocused: vi.fn(),
  inboxFocused: true,
  router: {
    push: vi.fn(),
    replace: vi.fn(),
    dismissAll: vi.fn(),
    setParams: vi.fn(),
  },
}));

vi.mock("react-native", () => {
  const flatten = (style: unknown): CSSProperties =>
    Object.assign({}, ...[style].flat(Number.POSITIVE_INFINITY).filter(Boolean));
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Alert: { alert: mocks.alert },
    Platform: { OS: "ios" },
    PlatformColor: (name: string) => name,
    StyleSheet: { create: <T,>(styles: T) => styles },
    useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
    Modal: View,
    ScrollView: View,
    TextInput: () => null,
    View,
    Text: ({ children, style }: { children?: ReactNode; style?: unknown }) => (
      <span style={flatten(style)}>{children}</span>
    ),
    Pressable: ({
      children,
      accessibilityRole,
      accessibilityLabel,
      onPress,
      style,
    }: {
      children?: ReactNode;
      accessibilityRole?: string;
      accessibilityLabel?: string;
      onPress?: () => void;
      style?: unknown;
    }) => {
      const merged = flatten(typeof style === "function" ? style({ pressed: false }) : style);
      return (
        <button
          type="button"
          data-role={accessibilityRole}
          aria-label={accessibilityLabel}
          // React Native's paddingHorizontal has no DOM equivalent, so expose it directly.
          data-padding-horizontal={(merged as { paddingHorizontal?: number }).paddingHorizontal}
          onClick={onPress}
          style={merged}
        >
          {children}
        </button>
      );
    },
  };
});
vi.mock("react-native-reanimated", () => ({ default: {} }));
vi.mock("@expo/ui/community/menu", () => ({ MenuView: () => null }));
vi.mock("expo-router", () => ({
  // Like expo-router, the effect reruns when its callback changes or the screen regains focus.
  useFocusEffect: (effect: () => (() => void) | undefined) =>
    useEffect(() => (mocks.inboxFocused ? effect() : undefined), [effect, mocks.inboxFocused]),
  useRouter: () => mocks.router,
  useNavigationContainerRef: () => ({ getCurrentRoute: mocks.getCurrentRoute }),
  useNavigation: () => ({ setOptions: vi.fn(), isFocused: mocks.isFocused }),
  useRoute: () => ({ key: "thread-1" }),
  useLocalSearchParams: () => ({ groupId: "group-b" }),
  Stack: { Screen: () => null },
}));
// The real server client reads React Native's __DEV__ global, which tests do not define.
vi.mock("../../api/api-server", () => ({}));
vi.mock("../../api/api", () => ({
  currentApiBase: () => "https://example.test",
  selectedSpaceId: () => "space-a",
  rpc: mocks.rpc,
  captureApiRequestContext: async (spaceId: string | null = "space-a") => ({
    apiBase: "https://example.test",
    sessionGeneration: 0,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
vi.mock("../../native/native", () => ({
  native: { tertiaryLabel: "tertiary" },
  useThemedStyles: (factory: () => unknown) => useMemo(factory, [factory]),
  useResolvedAppearance: () => "light",
  useMobileTokens: () => ({}),
}));
vi.mock("../../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../../api/user-error", () => ({ errorText: () => "failure" }));
vi.mock("../../search/search-inbox", () => ({
  removeFromSearchInbox: mocks.removeFromSearchInbox,
  addToSearchInbox: mocks.addToSearchInbox,
  searchInboxSession: () => ({ generation: 0, apiBase: "https://example.test" }),
}));
vi.mock("../../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../../thread/scroll/thread-edges", () => ({ threadEdgeOptions: () => ({}) }));
vi.mock("../../bots/avatar-life", () => ({ AvatarRow: () => null }));
vi.mock("../../../components/bots/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../../../components/bots/group-avatar", () => ({ GroupAvatar: () => null }));
vi.mock("../../../components/inbox/inbox-swipe-row", () => ({ InboxSwipeRow: () => null }));
vi.mock("../../../components/native/native-symbol", () => ({
  NativeSymbol: ({ ios }: { ios: string }) => <i data-symbol={ios} />,
}));
vi.mock("../../../components/thread/header/chat-header-title", () => ({
  publishChatTitle: () => undefined,
}));
vi.mock("../../../components/native/sheet-header", () => ({ trailingHeaderOptions: () => ({}) }));
vi.mock("../../../components/thread/header/thread-header-right", () => ({
  threadHeaderRight: () => ({}),
}));
vi.mock("../../../components/bots/bot-member-picker", () => ({ BotMemberPicker: () => null }));
vi.mock("../../../components/native/glass-title", () => ({ glassHeaderOptions: () => ({}) }));
vi.mock("../../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    fill,
    style,
  }: {
    label: string;
    onPress: () => void;
    fill?: boolean;
    style?: CSSProperties;
  }) => (
    <button type="button" onClick={onPress} data-fill={fill ? "true" : "false"} style={style}>
      {label}
    </button>
  ),
}));

let container: HTMLDivElement;
let root: Root;
const flush = () => act(async () => undefined);
// Cache updates reach the screen inside act instead of on a later timer.
notifyManager.setScheduler((callback) => callback());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.getCurrentRoute.mockReturnValue({ name: "bot-profile", params: { botId: "bot-b" } });
  mocks.rpc.mockReset();
  mocks.isFocused.mockReset().mockReturnValue(true);
  mocks.inboxFocused = true;
  mocks.alert.mockReset();
  mocks.removeFromSearchInbox.mockReset();
  mocks.addToSearchInbox.mockReset();
  for (const route of Object.values(mocks.router)) route.mockReset();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

/** Counts archive and restore signals, the way the inbox's archived count hears them. */
function listenForArchiveChanges() {
  const listener = vi.fn();
  const stop = onArchivedChatsChanged(listener);
  return { listener, stop };
}
const alertButton = (call: number, text: string) =>
  (mocks.alert.mock.calls[call]![2] as AlertButton[]).find((button) => button.text === text)!;

describe("archived chats row", () => {
  const styles = createInboxStyles();

  function render(count: number, compact = false) {
    const onPress = vi.fn();
    act(() =>
      root.render(
        <CompactRowsContext.Provider value={compact}>
          <ArchivedChatsRow count={count} onPress={onPress} />
        </CompactRowsContext.Provider>,
      ),
    );
    return onPress;
  }

  it("shows nothing until a chat is archived", () => {
    render(0);
    expect(container.innerHTML).toBe("");
  });

  it("names the archive with its count and a chevron, and opens it", () => {
    const onPress = render(3);
    const button = container.querySelector("button")!;
    expect(button.getAttribute("data-role")).toBe("button");
    expect(button.getAttribute("aria-label")).toBe("Archived, 3");
    expect(Array.from(button.querySelectorAll("span"), (span) => span.textContent)).toEqual([
      "Archived",
      "3",
    ]);
    expect(button.querySelectorAll("span")[1]!.style.fontSize).toBe(
      `${styles.sectionCount.fontSize}px`,
    );
    expect(button.querySelector("i")?.getAttribute("data-symbol")).toBe("chevron.right");
    act(() => button.click());
    expect(onPress).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "lines up with the section headers and fills a 44pt tap target (compact: %s)",
    (compact) => {
      render(3, compact);
      const button = container.querySelector("button")!;
      // The same inset as a section header, not the chat-name column past the avatar.
      expect(button.style.paddingInlineStart).toBe("");
      expect(button.getAttribute("data-padding-horizontal")).toBe(
        String(styles.sectionToggle.paddingHorizontal),
      );
      expect(button.style.paddingTop).toBe(`${styles.sectionToggle.paddingTop}px`);
      expect(button.style.minHeight).toBe("44px");
      expect(button.style.width).toBe("100%");
      const label = button.querySelector("span")!;
      expect(label.style.fontSize).toBe(`${styles.sectionTitle.fontSize}px`);
      expect(label.style.fontWeight).toBe(
        (styles.sectionTitle as { fontWeight?: string }).fontWeight ?? "",
      );
    },
  );

  it("sits at the very end of the inbox list and opens the existing Archived screen", () => {
    const onNewBot = vi.fn();
    act(() => root.render(<InboxListFooter onNewBot={onNewBot} archivedCount={3} />));
    expect(Array.from(container.children, (child) => child.textContent)).toEqual([
      "New bot",
      "Archived3",
    ]);
    const [newBot, archived] = Array.from(container.querySelectorAll("button"));
    act(() => newBot!.click());
    expect(onNewBot).toHaveBeenCalledOnce();
    act(() => archived!.click());
    expect(mocks.router.push).toHaveBeenCalledWith("/archived-bots");
    act(() => root.render(<InboxListFooter organizationId="work" archivedCount={2} />));
    act(() => container.querySelector("button")!.click());
    expect(mocks.router.push).toHaveBeenLastCalledWith({
      pathname: "/archived-bots",
      params: { organizationId: "work" },
    });
  });

  it("stretches New bot to a minimum height instead of leaving it to its content", () => {
    act(() => root.render(<InboxListFooter onNewBot={vi.fn()} archivedCount={0} />));
    const button = container.querySelector("button")!;
    // A row of the native list measures its content through the row: a button left to its own
    // size collapses to a tall, icon-only pill on iOS.
    // It spans the row and keeps a minimum height, rather than being measured through the row.
    // A minimum, not a fixed height, so a large Dynamic Type label can still grow.
    expect(button.dataset.fill).toBe("true");
    expect(button.style.minHeight).toBe("48px");
    expect(button.style.height).toBe("");
    expect(button.textContent).toBe("New bot");
  });

  it("offers no New bot once a Space has a chat", () => {
    act(() => root.render(<InboxListFooter archivedCount={0} />));
    expect(container.textContent).not.toContain("New bot");
  });
});

describe("archived count", () => {
  function Counter({
    spaceId,
    spaces,
    filter,
  }: {
    spaceId: string | null;
    spaces?: { id: string }[];
    filter?: string;
  }) {
    return <span>{useArchivedCount(spaceId ?? undefined, spaceId !== null, spaces, filter)}</span>;
  }
  const show = (spaceId: string | null) =>
    act(async () => root.render(<Counter spaceId={spaceId} />));

  function archive(counts: Record<string, [number | null, number]>) {
    mocks.rpc.mockImplementation(async (procedure, _input, options) => {
      if (procedure === "spaces/list")
        return { spaces: Object.keys(counts).map((id) => ({ id, inboxOrganizationId: id })) };
      const spaceId = options.requestContext.headers["x-rakazo-space-id"];
      const [bots, groups] = counts[spaceId]!;
      const count = procedure === "bots/listArchived" ? bots : groups;
      if (count === null) throw new Error("offline");
      return Array.from({ length: count }, (_, i) => ({ id: String(i) }));
    });
  }

  it("retains only the failed Space's previous bots when other archived lists change", async () => {
    archive({ "space-a": [2, 1], "space-b": [1, 0] });
    await show("space-a");
    archive({ "space-a": [null, 0], "space-b": [3, 1] });
    await act(async () => notifyArchivedChatsChanged());
    expect(container.textContent).toBe("6");
    archive({ "space-b": [null, 0] });
    await show("space-b");
    expect(container.textContent).toBe("3");
  });

  it("keeps a failed archive count across organization filters without counting hidden Spaces", async () => {
    const filter = (id: string) =>
      act(async () => root.render(<Counter spaceId="a" filter={id} />));
    archive({ a: [2, 0], b: [3, 0] });
    await filter("a");
    await filter("b");
    expect(container.textContent).toBe("3");
    archive({ a: [null, 0], b: [3, 0] });
    await filter("a");
    expect(container.textContent).toBe("2");
  });

  it("recounts when another organization enters the inbox without changing the current Space", async () => {
    archive({ "space-a": [0, 0] });
    await show("space-a");
    archive({ "space-a": [0, 0], "space-b": [1, 0] });
    await act(async () =>
      root.render(<Counter spaceId="space-a" spaces={[{ id: "space-a" }, { id: "space-b" }]} />),
    );
    expect(container.textContent).toBe("1");
  });

  it("loads on sign-in and listens for archive changes only while mounted", async () => {
    archive({ "space-a": [2, 1] });
    await show(null);
    expect(mocks.rpc).not.toHaveBeenCalled();
    await show("space-a");
    expect(container.textContent).toBe("3");
    archive({ "space-a": [0, 0] });
    await act(async () => notifyArchivedChatsChanged());
    expect(container.textContent).toBe("0");
    act(() => root.unmount());
    root = createRoot(container);
    mocks.rpc.mockClear();
    await act(async () => notifyArchivedChatsChanged());
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("hides the old count during a Space change and ignores superseded loads", async () => {
    archive({ "space-a": [2, 1] });
    await show("space-a");
    expect(container.textContent).toBe("3");
    const finish = deferred<{ spaces: { id: string }[] }>();
    mocks.rpc.mockReturnValueOnce(finish.promise);
    await show("space-b");
    expect(container.textContent).toBe("0");
    archive({ "space-b": [1, 0] });
    await act(async () => notifyArchivedChatsChanged());
    await act(async () => finish.resolve({ spaces: [] }));
    expect(container.textContent).toBe("1");
  });

  it("recounts when a chat changes while another screen covers the inbox", async () => {
    archive({ "space-a": [2, 1] });
    await show("space-a");
    mocks.inboxFocused = false;
    await show("space-a");
    archive({ "space-a": [1, 0] });
    mocks.rpc.mockClear();
    await act(async () => notifyArchivedChatsChanged());
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.inboxFocused = true;
    await show("space-a");
    expect(container.textContent).toBe("1");
  });

  it("recounts after a change that came while a count was still being read", async () => {
    archive({ "space-a": [2, 1] });
    const spaces = deferred<{ spaces: { id: string }[] }>();
    mocks.rpc.mockReturnValueOnce(spaces.promise);
    await show("space-a");
    mocks.inboxFocused = false;
    await show("space-a");
    await act(async () => notifyArchivedChatsChanged());
    await act(async () => spaces.resolve({ spaces: [{ id: "space-a" }] }));
    archive({ "space-a": [1, 0] });
    mocks.inboxFocused = true;
    await show("space-a");
    expect(container.textContent).toBe("1");
  });
});

describe("bot profile menu actions", () => {
  function renderActions() {
    let actions: { text: string; onPress: () => void }[] = [];
    function Header() {
      actions = useBotProfileActions("bot-b", "Bot");
      return null;
    }
    act(() => root.render(<Header />));
    return (text: string) => actions.find((action) => action.text === text)!;
  }
  const left = () =>
    mocks.router.dismissAll.mock.calls.length === 1 &&
    mocks.router.replace.mock.calls.length === 1 &&
    mocks.router.replace.mock.calls[0]![0] === "/";

  it("notifies only after archive succeeds, including while the inbox stays mounted", async () => {
    const { listener, stop } = listenForArchiveChanges();
    const action = renderActions();
    const finish = deferred();
    mocks.rpc.mockReturnValueOnce(finish.promise);
    action("Archive").onPress();
    expect(mocks.rpc).toHaveBeenCalledWith("bots/archive", { botId: "bot-b" });
    expect(listener).not.toHaveBeenCalled();
    expect(mocks.removeFromSearchInbox).not.toHaveBeenCalled();
    await act(async () => finish.resolve());
    expect(mocks.removeFromSearchInbox).toHaveBeenCalledWith("bot-b");
    expect(listener).toHaveBeenCalledOnce();
    expect(left()).toBe(true);
    mocks.rpc.mockRejectedValueOnce(new Error("offline"));
    action("Archive").onPress();
    await flush();
    expect(listener).toHaveBeenCalledOnce();
    expect(mocks.removeFromSearchInbox).toHaveBeenCalledOnce();
    expect(mocks.alert).toHaveBeenCalledExactlyOnceWith("Could not archive bot", "failure");
    stop();
  });

  it("opens the copy's chat once it is duplicated, and only once for repeated taps", async () => {
    const action = renderActions();
    const finish = deferred<{ id: string; name: string }>();
    mocks.rpc.mockReturnValueOnce(finish.promise);
    act(() => action("Duplicate").onPress());
    act(() => action("Duplicate").onPress());
    await flush();
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith(
      "bots/duplicate",
      { botId: "bot-b" },
      expect.objectContaining({ requestContext: expect.anything() }),
    );
    expect(mocks.router.push).not.toHaveBeenCalled();
    const copy = { id: "bot-c", name: "Bot (copy)" };
    await act(async () => finish.resolve(copy));
    expect(mocks.addToSearchInbox).toHaveBeenCalledWith(
      { kind: "bot", bot: copy },
      expect.anything(),
    );
    expect(mocks.router.dismissAll).toHaveBeenCalledOnce();
    expect(mocks.router.push).toHaveBeenCalledExactlyOnceWith({
      pathname: "/thread",
      params: { botId: "bot-c", name: "Bot (copy)" },
    });

    // A tap while the profile is still closing makes no second copy.
    act(() => action("Duplicate").onPress());
    await flush();
    expect(mocks.rpc.mock.calls.filter(([path]) => path === "bots/duplicate")).toHaveLength(1);
  });

  it("keeps the screen opened over the profile when the copy lands", async () => {
    const action = renderActions();
    const copy = { id: "bot-c", name: "Bot (copy)" };
    mocks.rpc.mockResolvedValueOnce(copy);
    act(() => action("Duplicate").onPress());
    mocks.isFocused.mockReturnValue(false);
    await flush();
    expect(mocks.addToSearchInbox).toHaveBeenCalledOnce();
    expect(mocks.router.dismissAll).not.toHaveBeenCalled();
    expect(mocks.router.push).not.toHaveBeenCalled();

    // Back on the profile, it duplicates again.
    mocks.isFocused.mockReturnValue(true);
    mocks.rpc.mockResolvedValueOnce({ id: "bot-d", name: "Bot (copy 2)" });
    act(() => action("Duplicate").onPress());
    await flush();
    expect(mocks.rpc.mock.calls.filter(([path]) => path === "bots/duplicate")).toHaveLength(2);
  });

  it("says when a bot could not be duplicated and stays on the profile", async () => {
    const action = renderActions();
    mocks.rpc.mockRejectedValueOnce(new Error("offline"));
    act(() => action("Duplicate").onPress());
    await flush();
    expect(mocks.alert).toHaveBeenCalledExactlyOnceWith("Could not duplicate bot", "failure");
    expect(mocks.router.dismissAll).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "does not show a late profile delete prompt after unmount (failure=%s)",
    async (fails) => {
      const action = renderActions();
      let finish!: () => void;
      mocks.rpc.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () => (fails ? reject(new Error("offline")) : resolve([]));
          }),
      );
      action("Delete").onPress();
      await act(async () => root.render(null));
      finish();
      await flush();
      expect(mocks.alert).not.toHaveBeenCalled();
    },
  );

  it("ignores repeated profile delete taps through preview and confirmation", async () => {
    const action = renderActions();
    let finish!: Deferred<unknown[]>;
    mocks.rpc.mockImplementationOnce(() => {
      finish = deferred<unknown[]>();
      return finish.promise;
    });
    action("Delete").onPress();
    action("Delete").onPress();
    await flush();
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    finish.resolve([]);
    await flush();
    action("Delete").onPress();
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    alertButton(0, "Cancel").onPress!();
    mocks.rpc.mockResolvedValueOnce([]);
    action("Delete").onPress();
    await flush();
    expect(mocks.alert).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ name: "bot-profile", params: { botId: "bot-b" } }, true],
    [{ name: "thread", params: { botId: "other-bot" } }, false],
    [{ name: "thread", params: { groupId: "removed-group" } }, true],
    [{ name: "thread", params: { groupId: "retained-group" } }, false],
    [{ name: "artifacts", params: { botId: "bot-b" } }, false],
    [{ name: "index" }, false],
    [undefined, false],
  ])(
    "only leaves a deleted bot's current route after the profile unmounts (%j)",
    async (route, shouldLeave) => {
      const { listener, stop } = listenForArchiveChanges();
      const action = renderActions();
      let finish!: () => void;
      mocks.rpc
        .mockResolvedValueOnce([{ id: "retained-group", name: "Outdated preview" }])
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = () => resolve({ ok: true, removedGroupIds: ["removed-group"] });
            }),
        );
      action("Delete").onPress();
      await flush();
      alertButton(0, "Keep memories").onPress!();
      expect(mocks.rpc).toHaveBeenLastCalledWith(
        "bots/remove",
        {
          botId: "bot-b",
          deleteMemories: false,
        },
        expect.objectContaining({ skipSpaceAuthRecovery: true }),
      );
      await act(async () => root.render(null));
      mocks.getCurrentRoute.mockReturnValue(route);
      await act(async () => finish());
      expect(listener).toHaveBeenCalledOnce();
      expect(left()).toBe(shouldLeave);
      if (!shouldLeave) {
        expect(mocks.router.dismissAll).not.toHaveBeenCalled();
        expect(mocks.router.replace).not.toHaveBeenCalled();
      }
      stop();
    },
  );

  it("notifies after confirmed deletion succeeds", async () => {
    const { listener, stop } = listenForArchiveChanges();
    const action = renderActions();
    mocks.rpc.mockResolvedValueOnce([]).mockResolvedValueOnce({});
    action("Delete").onPress();
    await flush();
    expect(listener).not.toHaveBeenCalled();
    alertButton(0, "Keep memories").onPress!();
    await flush();
    expect(mocks.rpc).toHaveBeenCalledWith(
      "bots/remove",
      {
        botId: "bot-b",
        deleteMemories: false,
      },
      expect.objectContaining({ skipSpaceAuthRecovery: true }),
    );
    expect(listener).toHaveBeenCalledOnce();
    expect(left()).toBe(true);
    stop();
  });
});

describe("group deletion archive notifications", () => {
  it("notifies after success and leaves the count unchanged on failure", async () => {
    const { listener, stop } = listenForArchiveChanges();
    let removeFails = false;
    mocks.rpc.mockImplementation((method: string) => {
      if (method === "groups/list") {
        return Promise.resolve([{ id: "group-b", name: "Group", members: [] }]);
      }
      if (method === "bots/list" || method === "bots/listArchived") return Promise.resolve([]);
      return removeFails ? Promise.reject(new Error("offline")) : Promise.resolve({});
    });
    await act(async () => root.render(<GroupSettingsScreen />));
    const deleteGroup = () =>
      Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Delete group",
      )!;

    removeFails = true;
    act(() => deleteGroup().click());
    alertButton(0, "Delete").onPress!();
    await flush();
    expect(listener).not.toHaveBeenCalled();
    expect(mocks.alert).toHaveBeenLastCalledWith("Could not delete group", "failure");

    removeFails = false;
    act(() => deleteGroup().click());
    alertButton(2, "Delete").onPress!();
    expect(listener).not.toHaveBeenCalled();
    await flush();
    expect(mocks.rpc).toHaveBeenCalledWith(
      "groups/remove",
      { groupId: "group-b" },
      expect.anything(),
    );
    expect(listener).toHaveBeenCalledOnce();
    expect(mocks.router.replace).toHaveBeenCalledWith("/");
    stop();
  });
});
