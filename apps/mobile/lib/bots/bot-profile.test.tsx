// @vitest-environment jsdom

import type { Routine } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, createElement, useEffect, useLayoutEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ArtifactsScreen from "../../app/artifacts";
import BotProfile from "../../app/bot-profile";
import RoutineDetail from "../../app/routine";
import RoutineRuns from "../../app/routine-runs";
import RoutinesScreen from "../../app/routines";
import type * as NativeControls from "../native/native-controls";
import { queryClient } from "../query/query";
import type * as RoutineHelpers from "../routines/routine";
import { ROUTINES_RETRY_MS } from "../routines/routine-store";
import { onConversationCleared } from "../thread/conversation-cleared";

vi.mock("../native/haptics", () => ({
  hapticImpact: vi.fn(),
  hapticSelection: vi.fn(),
  hapticSuccess: vi.fn(),
}));

const {
  rpc,
  push,
  alert,
  afterChatNotifyChange,
  listSpaceArtifacts,
  removeArtifact,
  params,
  color,
  focus,
  session,
  requestContext,
  screen,
} = vi.hoisted(() => ({
  rpc: vi.fn(),
  push: vi.fn(),
  alert: vi.fn(),
  afterChatNotifyChange: vi.fn(async () => undefined),
  listSpaceArtifacts: vi.fn(),
  removeArtifact: vi.fn(),
  params: { current: {} as Record<string, string> },
  color: new Proxy({}, { get: (_, key) => String(key) }),
  focus: new Set<() => (() => void) | undefined>(),
  session: { generation: 0 },
  requestContext: vi.fn(),
  screen: {
    options: {} as Record<string, unknown>,
    search: null as null | { onChangeText: (event: { nativeEvent: { text: string } }) => void },
    // A short list makes FlatList ask for more as soon as it lays out, before effects run.
    endOnLayout: false,
  },
}));

const spaceChangeListeners = vi.hoisted(() => new Map<string, Set<() => unknown>>());
vi.mock("../api/roster-signals", () => ({
  useSpaceChanges: (kind: string, onChange: () => unknown, enabled: boolean) => {
    useEffect(() => {
      if (!enabled) return;
      const listeners = spaceChangeListeners.get(kind) ?? new Set();
      spaceChangeListeners.set(kind, listeners);
      listeners.add(onChange);
      return () => void listeners.delete(onChange);
    }, [kind, onChange, enabled]);
  },
}));
/** Signals a routine change, waiting for the reads it starts unless one is held open. */
const routinesChanged = () =>
  act(async () => {
    const reads = [...(spaceChangeListeners.get("routines") ?? [])].map((listener) => listener());
    await Promise.race([
      Promise.allSettled(reads),
      vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(0) : flush(),
    ]);
  });

vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../api/api", () => ({
  rpc,
  currentApiBase: () => "https://api.example",
  selectedSpaceId: () => "space-a",
  captureApiRequestContext: requestContext,
}));
vi.mock("../api/session", () => ({
  loadSessionToken: async () => "token",
  currentSessionGeneration: () => session.generation,
}));
vi.mock("../notifications/live-notifications", () => ({ afterChatNotifyChange }));
vi.mock("../artifacts/artifacts", () => ({
  listSpaceArtifacts,
  removeArtifact,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-router", () => ({
  Stack: {
    Screen: ({ options }: { options: Record<string, unknown> }) => {
      screen.options = options;
      return null;
    },
  },
  useRouter: () => ({ push }),
  useNavigationContainerRef: () => ({
    getCurrentRoute: () => ({ name: "bot-profile", params: params.current }),
  }),
  useNavigation: () => ({
    setOptions: (options: { headerSearchBarOptions?: typeof screen.search }) => {
      screen.search = options.headerSearchBarOptions ?? null;
    },
  }),
  useLocalSearchParams: () => params.current,
  useIsFocused: () => true,
  useFocusEffect: (effect: () => (() => void) | undefined) => {
    useEffect(effect, [effect]);
    // Lets a test bring the screen back into view.
    useEffect(() => {
      focus.add(effect);
      return () => void focus.delete(effect);
    }, [effect]);
  },
}));
// iOS 26, where the profile's menu is a native header item.
vi.mock("../native/native-controls", async (importOriginal) => ({
  ...(await importOriginal<typeof NativeControls>()),
  iosAtLeast: () => true,
}));
vi.mock("react-native", () => {
  const view = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    Platform: { OS: "ios" },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ fontScale: 1, width: 390 }),
    ActivityIndicator: () => createElement("progress"),
    Alert: { alert },
    BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
    RefreshControl: ({ onRefresh }: { onRefresh: () => void }) =>
      createElement("button", { type: "button", onClick: onRefresh }, "Refresh files"),
    ScrollView: view,
    View: view,
    Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
    TextInput: ({ value, onChangeText }: { value?: string; onChangeText?: (s: string) => void }) =>
      createElement("input", {
        value,
        onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value),
      }),
    Pressable: ({
      children,
      onPress,
      onLongPress,
      accessibilityLabel,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      onLongPress?: () => void;
      accessibilityLabel?: string;
    }) =>
      createElement(
        "button",
        {
          type: "button",
          onClick: onPress,
          onContextMenu: onLongPress,
          "aria-label": accessibilityLabel,
        },
        children,
      ),
    FlatList: ({
      ListHeaderComponent,
      ListEmptyComponent,
      data = [],
      keyExtractor,
      renderItem,
      onEndReached,
      refreshControl,
    }: {
      ListHeaderComponent?: ReactNode;
      ListEmptyComponent?: ReactNode;
      data?: unknown[];
      keyExtractor?: (item: unknown) => string;
      renderItem?: (info: { item: unknown }) => ReactNode;
      onEndReached?: () => void;
      refreshControl?: ReactNode;
    }) => {
      useLayoutEffect(() => {
        if (screen.endOnLayout) onEndReached?.();
      });
      return createElement(
        "div",
        null,
        ListHeaderComponent,
        refreshControl,
        data.length === 0
          ? ListEmptyComponent
          : data.map((item) =>
              createElement("div", { key: keyExtractor?.(item) }, renderItem?.({ item })),
            ),
        onEndReached
          ? createElement("button", { type: "button", onClick: onEndReached }, "End of list")
          : null,
      );
    },
  };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../native/native", () => ({
  native: color,
  useMobileTokens: () => color,
  useThemedStyles: (createStyles: () => unknown) => createStyles(),
  useResolvedAppearance: () => "light",
}));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => color }));
vi.mock("../routines/routine", async (importOriginal) => ({
  ...(await importOriginal<typeof RoutineHelpers>()),
  deviceTimeZone: () => "Europe/Berlin",
}));
vi.mock("../../components/bots/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../../components/native/native-switch", () => ({
  NativeSwitch: ({
    accessibilityLabel,
    disabled,
    onValueChange,
    value,
  }: {
    accessibilityLabel: string;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
    value: boolean;
  }) =>
    createElement("input", {
      type: "checkbox",
      "aria-label": accessibilityLabel,
      checked: value,
      disabled,
      onChange: () => onValueChange(!value),
      // A native switch takes its own touches; the row around it doesn't see them.
      onClick: (event: Event) => event.stopPropagation(),
    }),
}));
vi.mock("../../components/cards/run-error-sheet", () => ({
  useRunError: (details: string | null) => (details ? { summary: `summary: ${details}` } : null),
  RunErrorSheet: ({ details }: { details: string | null }) =>
    details ? createElement("dialog", { open: true }, details) : null,
}));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../components/thread/routine-event-row", () => ({ WebhookKeyButton: () => null }));
vi.mock("../../components/native/native-segmented-control", () => ({
  NativeSegmentedControl: ({
    options,
    onChange,
  }: {
    options: { value: string; label: string }[];
    onChange: (value: string) => void;
  }) =>
    createElement(
      "nav",
      null,
      options.map((option) =>
        createElement(
          "button",
          { key: option.value, type: "button", onClick: () => onChange(option.value) },
          option.label,
        ),
      ),
    ),
}));
vi.mock("../../components/routines/routine-email-trigger", () => ({
  RoutineEmailTrigger: () => null,
}));
vi.mock("../../components/bots/bot-email", () => ({
  useBotEmail: () => ({ address: null, ownerDomain: "", setAddress: () => undefined }),
  useBotEmailRows: () => [],
}));
vi.mock("../../components/ui/row-accessories", () => ({ Chevron: () => null }));

const routine = (id: string, name: string, partial: Partial<Routine> = {}) => ({
  id,
  name,
  prompt: "Check the inbox",
  active: true,
  crons: [],
  timezone: "Europe/Berlin",
  webhookEnabled: false,
  githubEnabled: false,
  messageProvider: null,
  emailSenders: null,
  eventFilters: {},
  nextRunAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...partial,
});

// Cached reads reach the screens in the same act() as the answer, as in the other query tests.
notifyManager.setScheduler((callback) => callback());

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  params.current = { botId: "bot-fixture", name: "Fixture" };
  // Each test starts a new session, so routines read in one never show in the next.
  session.generation += 1;
  requestContext.mockImplementation(async () => ({
    apiBase: "https://api.example",
    headers: { "x-rakazo-space-id": "space-a" },
    sessionGeneration: session.generation,
  }));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.useRealTimers();
  queryClient.clear();
});

async function render(element: ReactNode) {
  await act(async () => {
    root.render(element);
  });
}

function button(label: string) {
  const match = [...container.querySelectorAll("button")].find((node) =>
    node.textContent?.includes(label),
  );
  if (!match) throw new Error(`No button "${label}" in: ${container.textContent}`);
  return match;
}

const fixtureBot = {
  id: "bot-fixture",
  name: "Fixture",
  color: "c",
  threadId: "thread-fixture",
  notifyOnFinish: true,
};

function profileRpc(
  routines: () => Promise<unknown>,
  {
    bot = async () => fixtureBot,
    update = async () => {
      throw new Error("unexpected bots/update");
    },
    updateRoutine = async () => {
      throw new Error("unexpected routines/update");
    },
    removeRoutine = async () => {
      throw new Error("unexpected routines/remove");
    },
    history = async () => ({ runs: [], nextCursor: null }),
    computer = async () => ({ state: "stopped" }),
  }: {
    bot?: () => Promise<unknown>;
    update?: (input: { notifyOnFinish?: boolean }) => Promise<unknown>;
    updateRoutine?: (input: { routineId: string; active: boolean }) => Promise<unknown>;
    removeRoutine?: (input: { routineId: string }) => Promise<unknown>;
    history?: (input: { routineId: string; before?: unknown }) => Promise<unknown>;
    computer?: () => Promise<unknown>;
  } = {},
) {
  rpc.mockImplementation((procedure: string, input: never) => {
    if (procedure === "bots/get") return bot();
    if (procedure === "routines/list") return routines();
    if (procedure === "bots/update") return update(input);
    if (procedure === "routines/update") return updateRoutine(input);
    if (procedure === "routines/remove") return removeRoutine(input);
    if (procedure === "routines/history") return history(input);
    if (procedure === "computer/status") return computer();
    return Promise.reject(new Error(`unexpected ${procedure}`));
  });
}

const listCalls = () => rpc.mock.calls.filter(([procedure]) => procedure === "routines/list");
const routinesRow = () => button("Routines");

describe("bot profile", () => {
  async function openPersonalSources(handle: (procedure: string, input: never) => unknown) {
    rpc.mockImplementation(async (procedure: string, input: never) => {
      if (procedure === "me") return { userId: "owner" };
      if (procedure === "bots/get") return { ...fixtureBot, ownerId: "owner" };
      if (procedure === "routines/list") return [];
      if (procedure === "computer/status") return { state: "stopped" };
      return handle(procedure, input);
    });
    await render(createElement(BotProfile));
    if (!params.current.suggestions) await act(async () => button("Email and calendar").click());
  }

  it("rechecks the alerted item from the owner's list and allows dismissal during cooldown", async () => {
    params.current.suggestions = "alerted";
    const open = vi.fn((_input: unknown) => null);
    const change = vi.fn();
    const expiresAt = Date.now() + 60_000;
    await openPersonalSources((procedure, input) => {
      if (procedure === "proactive/list")
        return {
          items: [
            { id: "other", sourceId: "work", title: "Work", expiresAt },
            { id: "alerted", sourceId: "home", title: "Home", expiresAt },
          ],
          sources: [],
        };
      if (procedure === "proactive/open") return open(input);
      if (procedure === "proactive/change") return change(input);
      throw new Error(procedure);
    });
    expect(open).toHaveBeenCalledExactlyOnceWith({
      botId: fixtureBot.id,
      sourceId: "home",
      itemId: "alerted",
    });
    await act(async () => button("Dismiss").click());
    expect(change).toHaveBeenCalledExactlyOnceWith({
      botId: fixtureBot.id,
      sourceId: "home",
      action: { kind: "dismiss", itemId: "alerted" },
    });
    expect(open).toHaveBeenCalledOnce();
  });

  it("uses explicit consent for delivered mail and drops the calendar interval when switching sources", async () => {
    const enable = vi.fn();
    await openPersonalSources((procedure, input) => {
      if (procedure === "proactive/list") return { items: [], sources: [], replaceRequired: true };
      if (procedure === "proactive/options")
        return [
          { id: "agenda", name: "Team calendar", kind: "agenda" },
          {
            id: "mail",
            name: "Bot mailbox",
            kind: "bot",
            consent: { key: "agreed", recipient: "Fixture provider", model: "Fixture model" },
          },
        ];
      if (procedure === "proactive/enable") return enable(input);
      throw new Error(procedure);
    });
    await act(async () => button("Add source").click());
    await act(async () => button("Team calendar").click());
    const interval = () =>
      container.querySelector<HTMLInputElement>('input:not([type="checkbox"])');
    expect(interval()?.value).toBe("15");
    await act(async () => button("Bot mailbox").click());
    expect(interval()).toBeNull();
    expect(enable).not.toHaveBeenCalled();
    await act(async () => button("Switch bot and enable").click());
    expect(enable).toHaveBeenCalledExactlyOnceWith({
      botId: fixtureBot.id,
      optionId: "mail",
      consentKey: "agreed",
      everyMinutes: undefined,
      replace: true,
    });
  });

  it("edits one calendar's interval through the native profile without changing other sources", async () => {
    const change = vi.fn();
    await openPersonalSources((procedure, input) => {
      if (procedure === "proactive/list")
        return {
          items: [],
          sources: [
            { id: "work", name: "Team agenda", everyMinutes: 15 },
            { id: "mail", name: "Mailbox", everyMinutes: null },
          ],
        };
      if (procedure === "proactive/change") return change(input);
      throw new Error(procedure);
    });
    await act(async () => button("Team agenda").click());
    const field = container.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "77");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save interval").click());
    expect(change).toHaveBeenCalledExactlyOnceWith({
      botId: fixtureBot.id,
      sourceId: "work",
      action: { kind: "interval", everyMinutes: 77 },
    });
  });
  it("links the bot's settings and features in order of priority", async () => {
    profileRpc(async () => [], { bot: async () => ({ ...fixtureBot, meetingsEnabled: true }) });
    await render(createElement(BotProfile));

    expect(container.textContent).toContain("Fixture");
    const rows = [...container.querySelectorAll("button")].map((node) => node.textContent);
    expect(rows.slice(0, 6)).toEqual([
      "Edit",
      "Computer",
      "Routines0 on",
      "Pages",
      "Artifacts",
      "Meetings",
    ]);
    button("Edit").click();
    button("Computer").click();
    routinesRow().click();
    button("Pages").click();
    button("Artifacts").click();
    button("Meetings").click();
    expect(push.mock.calls).toEqual([
      [{ pathname: "/bot-settings", params: { botId: "bot-fixture" } }],
      [{ pathname: "/computer", params: { botId: "bot-fixture", name: "Fixture" } }],
      [{ pathname: "/routines", params: { botId: "bot-fixture", name: "Fixture" } }],
      [{ pathname: "/pages", params: { botId: "bot-fixture" } }],
      [{ pathname: "/artifacts", params: { botId: "bot-fixture" } }],
      [{ pathname: "/meetings", params: { botId: "bot-fixture" } }],
    ]);
  });

  it("keeps the bot's less common actions in its … menu, and clears the open chat", async () => {
    profileRpc(async () => []);
    await render(createElement(BotProfile));
    const [menu] = (
      screen.options.unstable_headerRightItems as () => {
        menu: { items: { label: string; onPress: () => void }[] };
      }[]
    )();
    const items = menu!.menu.items;
    expect(items.map((item) => item.label)).toEqual([
      "Duplicate",
      "Export chat",
      "Archive",
      "Clear conversation",
      "Delete",
    ]);
    const cleared = vi.fn();
    const stop = onConversationCleared(cleared);
    items[3]!.onPress();
    const [, , buttons] = alert.mock.lastCall as [
      string,
      string,
      { text: string; onPress?: () => void }[],
    ];
    rpc.mockResolvedValueOnce({});
    await act(async () => buttons.find((button) => button.text === "Clear")!.onPress!());
    expect(rpc).toHaveBeenCalledWith("threads/clear", { botId: "bot-fixture" });
    expect(cleared).toHaveBeenCalledWith("bot-fixture");
    stop();

    rpc.mockRejectedValueOnce(new Error("This chat is too long to export"));
    await act(async () => items[1]!.onPress());
    await flush();
    expect(rpc).toHaveBeenCalledWith(
      "threads/exportMarkdown",
      { botId: "bot-fixture" },
      expect.anything(),
    );
    expect(alert).toHaveBeenLastCalledWith(
      "Could not export chat",
      "This chat is too long to export",
    );
  });

  it.each([
    ["running", "Running"],
    ["suspended", "Asleep"],
    ["stopped", ""],
  ])("shows a %s computer on its row", async (state, value) => {
    profileRpc(async () => [], { computer: async () => ({ state }) });
    await render(createElement(BotProfile));
    expect(button("Computer").textContent).toBe(`Computer${value}`);
  });

  it("shows no computer state from an earlier visit until this one's read answers", async () => {
    let status = deferred<unknown>();
    profileRpc(async () => [], { computer: () => status.promise });
    await render(createElement(BotProfile));
    await act(async () => status.resolve({ state: "running" }));
    expect(button("Computer").textContent).toBe("ComputerRunning");
    await act(async () => root.render(null));
    status = deferred<unknown>();
    await render(createElement(BotProfile));
    expect(button("Computer").textContent).toBe("Computer");
    await act(async () => status.resolve({ state: "suspended" }));
    expect(button("Computer").textContent).toBe("ComputerAsleep");
  });

  it.each([
    ["no routines", [], "0 on"],
    [
      "two of three on",
      [
        routine("r1", "Morning digest"),
        routine("r2", "Weekly report", { active: false }),
        routine("r3", "Inbox webhook", { webhookEnabled: true }),
      ],
      "2 on",
    ],
  ])("counts the routines that are on (%s)", async (_, rows, count) => {
    profileRpc(async () => rows);
    await render(createElement(BotProfile));
    expect(routinesRow().textContent).toBe(`Routines${count}`);
    // The routines themselves are on the Routines screen, not the profile.
    expect(container.textContent).not.toContain("Morning digest");
  });

  it("shows the row without a count until the first read lands", async () => {
    let load!: Deferred<unknown>;
    profileRpc(() => {
      load = deferred<unknown>();
      return load.promise;
    });
    await render(createElement(BotProfile));
    expect(rpc).toHaveBeenCalledWith("routines/list", { botId: "bot-fixture" }, expect.anything());
    expect(routinesRow().textContent).toBe("Routines");

    await act(async () => load.resolve([routine("r1", "Morning digest")]));
    expect(routinesRow().textContent).toBe("Routines1 on");
  });

  it("tries a failed read once more, then keeps the row without a count", async () => {
    vi.useFakeTimers();
    profileRpc(async () => {
      throw new Error("offline");
    });
    await render(createElement(BotProfile));
    await act(async () => vi.advanceTimersByTimeAsync(ROUTINES_RETRY_MS));

    expect(listCalls()).toHaveLength(2);
    expect(routinesRow().textContent).toBe("Routines");
    expect(container.textContent).not.toContain("offline");
    routinesRow().click();
    expect(push).toHaveBeenCalledWith({
      pathname: "/routines",
      params: { botId: "bot-fixture", name: "Fixture" },
    });
  });

  it("shows the count from a failed first try once the retry succeeds", async () => {
    vi.useFakeTimers();
    let fail = true;
    profileRpc(async () => {
      if (fail) {
        fail = false;
        throw new Error("offline");
      }
      return [routine("r1", "Morning digest")];
    });
    await render(createElement(BotProfile));
    expect(routinesRow().textContent).toBe("Routines");
    await act(async () => vi.advanceTimersByTimeAsync(ROUTINES_RETRY_MS));
    expect(routinesRow().textContent).toBe("Routines1 on");
  });

  it("reads again when routines change while shown, never on a timer", async () => {
    vi.useFakeTimers();
    let rows = [routine("r1", "Morning digest")];
    profileRpc(async () => rows);
    await render(createElement(BotProfile));
    expect(listCalls()).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(listCalls()).toHaveLength(1);

    rows = [...rows, routine("r2", "Weekly report", { createdAt: "2026-02-01T00:00:00.000Z" })];
    await routinesChanged();
    expect(listCalls()).toHaveLength(2);
    expect(routinesRow().textContent).toBe("Routines2 on");

    act(() => root.unmount());
    await routinesChanged();
    expect(listCalls()).toHaveLength(2);
    root = createRoot(container);
  });

  it("keeps routines in memory only for the session", async () => {
    profileRpc(async () => [routine("r1", "Morning digest")]);
    await render(createElement(BotProfile));
    expect(routinesRow().textContent).toBe("Routines1 on");
    act(() => root.unmount());

    session.generation += 1;
    root = createRoot(container);
    profileRpc(() => new Promise(() => undefined));
    await render(createElement(BotProfile));
    expect(routinesRow().textContent).toBe("Routines");
  });
});

describe("bot profile notifications", () => {
  const footer = "Get notified when this Bot finishes or needs input";
  const notificationsSwitch = () =>
    container.querySelector<HTMLInputElement>('input[aria-label="Notifications"]');

  it("keeps the confirmed switch when a stale read lands during device sync and refresh fails", async () => {
    const stale = deferred<typeof fixtureBot>();
    const sync = deferred<undefined>();
    afterChatNotifyChange.mockImplementationOnce(() => sync.promise);
    const bot = vi
      .fn()
      .mockResolvedValueOnce(fixtureBot)
      .mockReturnValueOnce(stale.promise)
      .mockRejectedValueOnce(new Error("offline"));
    profileRpc(async () => [], {
      bot,
      update: async () => ({ ...fixtureBot, notifyOnFinish: false }),
    });
    await render(createElement(BotProfile));
    await act(async () => {
      for (const effect of focus) effect();
    });
    await act(async () => notificationsSwitch()!.click());
    expect(afterChatNotifyChange).toHaveBeenCalledTimes(1);
    await act(async () => stale.resolve(fixtureBot));
    await act(async () => sync.resolve(undefined));
    expect(bot).toHaveBeenCalledTimes(3);
    expect(notificationsSwitch()!.checked).toBe(false);
  });

  it("shows no switch until the bot has loaded", async () => {
    let load!: Deferred<unknown>;
    profileRpc(async () => [], {
      bot: () => {
        load = deferred<unknown>();
        return load.promise;
      },
    });
    await render(createElement(BotProfile));
    expect(notificationsSwitch()).toBeNull();
    expect(container.textContent).not.toContain(footer);

    await act(async () => load.resolve({ ...fixtureBot, notifyOnFinish: false }));
    expect(notificationsSwitch()?.checked).toBe(false);
  });

  it.each([true, false])(
    "shows the bot's setting (%s) after the routines, with what it covers",
    async (notifyOnFinish) => {
      profileRpc(async () => [routine("r1", "Morning digest")], {
        bot: async () => ({ ...fixtureBot, notifyOnFinish }),
      });
      await render(createElement(BotProfile));

      expect(notificationsSwitch()?.checked).toBe(notifyOnFinish);
      const text = container.textContent ?? "";
      expect(text.indexOf("Notifications")).toBeGreaterThan(text.indexOf("Routines"));
      expect(text.indexOf(footer)).toBeGreaterThan(text.indexOf("Notifications"));
    },
  );

  const updates = () =>
    rpc.mock.calls
      .filter(([procedure]) => procedure === "bots/update")
      .map(([procedure, input]) => [procedure, input]);
  /** A server holding the bot's setting; each write waits until the test answers it. */
  function notifyServer(initial: boolean) {
    const server = { notify: initial, writes: [] as Deferred<void>[] };
    profileRpc(async () => [], {
      bot: async () => ({ ...fixtureBot, notifyOnFinish: server.notify }),
      update: async (input) => {
        const write = deferred<void>();
        server.writes.push(write);
        await write.promise;
        server.notify = input.notifyOnFinish!;
        return { ...fixtureBot, notifyOnFinish: server.notify };
      },
    });
    return server;
  }

  it("saves at once and keeps the switch enabled while saving", async () => {
    const server = notifyServer(false);
    await render(createElement(BotProfile));

    await act(async () => notificationsSwitch()!.click());
    expect(notificationsSwitch()!.checked).toBe(true);
    expect(notificationsSwitch()!.disabled).toBe(false);
    expect(updates()).toEqual([["bots/update", { botId: "bot-fixture", notifyOnFinish: true }]]);
    expect(afterChatNotifyChange).not.toHaveBeenCalled();

    await act(async () => server.writes[0]!.resolve());
    expect(notificationsSwitch()!.checked).toBe(true);
    expect(notificationsSwitch()!.disabled).toBe(false);
    expect(updates()).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it("keeps rapid on/off/on taps responsive and skips the redundant queued save", async () => {
    const server = notifyServer(false);
    await render(createElement(BotProfile));
    for (const checked of [true, false, true]) {
      await act(async () => notificationsSwitch()!.click());
      expect(notificationsSwitch()!.checked).toBe(checked);
      expect(notificationsSwitch()!.disabled).toBe(false);
    }
    expect(updates()).toEqual([["bots/update", { botId: "bot-fixture", notifyOnFinish: true }]]);
    await act(async () => server.writes[0]!.resolve());
    expect(notificationsSwitch()!.checked).toBe(true);
    expect(updates()).toHaveLength(1);
    expect(afterChatNotifyChange).toHaveBeenCalledExactlyOnceWith(
      "https://api.example",
      "token",
      "space-a",
      { botId: "bot-fixture", threadId: "thread-fixture", notify: true },
    );
  });

  it("serializes taps and reverts a failed queued save to the last confirmed value", async () => {
    const server = notifyServer(false);
    await render(createElement(BotProfile));
    await act(async () => notificationsSwitch()!.click());
    await act(async () => notificationsSwitch()!.click());
    expect(notificationsSwitch()!.checked).toBe(false);
    expect(server.writes).toHaveLength(1);
    await act(async () => server.writes[0]!.resolve());
    expect(updates()).toEqual([
      ["bots/update", { botId: "bot-fixture", notifyOnFinish: true }],
      ["bots/update", { botId: "bot-fixture", notifyOnFinish: false }],
    ]);
    await act(async () => server.writes[1]!.reject(new Error("offline")));
    expect(notificationsSwitch()!.checked).toBe(true);
    expect(notificationsSwitch()!.disabled).toBe(false);
    expect(alert).toHaveBeenCalledWith("Could not update notifications", "offline");
    expect(afterChatNotifyChange).toHaveBeenCalledTimes(1);
  });

  it.each(["before", "during"])(
    "keeps the change when a reload that started %s the save returns the old value",
    async (when) => {
      const reads: Array<(bot: unknown) => void> = [];
      let save!: Deferred;
      profileRpc(async () => [], {
        bot: () => new Promise((resolve) => reads.push(resolve)),
        update: async () => {
          save = deferred();
          await save.promise;
          return { ...fixtureBot, notifyOnFinish: false };
        },
      });
      await render(createElement(BotProfile));
      await act(async () => reads[0]!(fixtureBot));
      const refocus = () =>
        act(async () => {
          for (const effect of focus) effect();
        });

      if (when === "before") await refocus();
      await act(async () => notificationsSwitch()!.click());
      if (when === "during") {
        await refocus();
        await act(async () => reads[1]!(fixtureBot));
        expect(notificationsSwitch()!.checked).toBe(false);
      }
      await act(async () => save.resolve());
      if (when === "before") await act(async () => reads[1]!(fixtureBot));
      expect(notificationsSwitch()!.checked).toBe(false);
      // The read after the save shows the server's value.
      await act(async () => reads[2]!({ ...fixtureBot, name: "Reloaded", notifyOnFinish: false }));
      expect(container.textContent).toContain("Reloaded");
      expect(notificationsSwitch()!.checked).toBe(false);

      await refocus();
      await act(async () => reads[3]!(fixtureBot));
      expect(notificationsSwitch()!.checked).toBe(true);
    },
  );

  it("moves the switch back and says so when the save fails", async () => {
    profileRpc(async () => [], {
      update: async () => {
        throw new Error("offline");
      },
    });
    await render(createElement(BotProfile));

    await act(async () => notificationsSwitch()!.click());
    expect(notificationsSwitch()!.checked).toBe(true);
    expect(notificationsSwitch()!.disabled).toBe(false);
    expect(alert).toHaveBeenCalledWith("Could not update notifications", "offline");
    expect(afterChatNotifyChange).not.toHaveBeenCalled();
  });

  it("brings the device in line after turning notifications off", async () => {
    profileRpc(async () => [], {
      bot: async () => ({ ...fixtureBot, notifyOnFinish: true }),
      update: async () => ({ ...fixtureBot, notifyOnFinish: false }),
    });
    await render(createElement(BotProfile));

    await act(async () => notificationsSwitch()!.click());
    expect(afterChatNotifyChange).toHaveBeenCalledExactlyOnceWith(
      "https://api.example",
      "token",
      "space-a",
      { botId: "bot-fixture", threadId: "thread-fixture", notify: false },
    );
  });
});

describe("routines screen", () => {
  const digest = () =>
    routine("r1", "Morning digest", {
      crons: ["30 7 * * *"],
      nextRunAt: "2026-10-26T06:30:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  const report = () =>
    routine("r2", "Weekly report", {
      active: false,
      crons: ["43 */2 * * *"],
      createdAt: "2026-02-01T00:00:00.000Z",
    });
  const switchFor = (name: string) =>
    container.querySelector<HTMLInputElement>(`input[aria-label="Active: ${name}"]`);
  const rowFor = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const rowTexts = () =>
    [...container.querySelectorAll("button[aria-label]")].map((node) => node.textContent);

  it("lists routines oldest first with their schedule, state and switch", async () => {
    // The server's order and the next run don't decide the order.
    profileRpc(async () => [report(), digest()]);
    await render(createElement(RoutinesScreen));

    expect(rowTexts()).toEqual([
      "Morning digestEvery day at 7:30 AM",
      "Weekly reportEvery 2 hours at :43, Paused",
    ]);
    expect(rowFor("Morning digest, On")).toBeTruthy();
    expect(rowFor("Weekly report, Off")).toBeTruthy();
    expect(switchFor("Morning digest")?.checked).toBe(true);
    expect(switchFor("Weekly report")?.checked).toBe(false);
  });

  it("opens a routine from its text, not from its switch", async () => {
    profileRpc(async () => [digest()], {
      updateRoutine: () => new Promise(() => undefined),
    });
    await render(createElement(RoutinesScreen));
    await act(async () => switchFor("Morning digest")!.click());
    expect(push).not.toHaveBeenCalled();

    rowFor("Morning digest, Off")!.click();
    expect(push).toHaveBeenCalledWith({
      pathname: "/routine",
      params: { botId: "bot-fixture", botName: "Fixture", routineId: "r1", origin: "profile" },
    });
  });

  it("shows a spinner, then the empty text and a way to create one", async () => {
    let load!: Deferred<unknown>;
    profileRpc(() => {
      load = deferred<unknown>();
      return load.promise;
    });
    await render(createElement(RoutinesScreen));
    expect(container.querySelector("progress")).toBeTruthy();
    expect(container.textContent).toBe("");

    await act(async () => load.resolve([]));
    expect(container.querySelector("progress")).toBeNull();
    expect(container.textContent).toBe("Ask this Bot in chat to set up a routine.New routine");
    rowFor("New routine")!.click();
    expect(push).toHaveBeenCalledWith({
      pathname: "/routine",
      params: { botId: "bot-fixture", botName: "Fixture", origin: "profile" },
    });
  });

  it("offers Try again after a failed read and its retry, and reloads", async () => {
    vi.useFakeTimers();
    let fail = true;
    profileRpc(async () => {
      if (fail) throw new Error("offline");
      return [digest()];
    });
    await render(createElement(RoutinesScreen));
    expect(container.querySelector("progress")).toBeTruthy();
    await act(async () => vi.advanceTimersByTimeAsync(ROUTINES_RETRY_MS));
    expect(container.textContent).toBe("Could not load routinesTry again");

    fail = false;
    await act(async () => button("Try again").click());
    expect(rowFor("Morning digest, On")).toBeTruthy();
  });

  it("keeps the list when a later read fails", async () => {
    vi.useFakeTimers();
    let fail = false;
    profileRpc(async () => {
      if (fail) throw new Error("offline");
      return [digest()];
    });
    await render(createElement(RoutinesScreen));
    fail = true;
    await routinesChanged();
    await act(async () => vi.advanceTimersByTimeAsync(ROUTINES_RETRY_MS));
    expect(listCalls()).toHaveLength(3);
    expect(rowFor("Morning digest, On")).toBeTruthy();
    expect(container.textContent).not.toContain("Could not load routines");
  });

  it("shows what the profile read at once and still reads again", async () => {
    profileRpc(async () => [digest()]);
    await render(createElement(BotProfile));
    act(() => root.unmount());
    root = createRoot(container);

    profileRpc(() => new Promise(() => undefined));
    await render(createElement(RoutinesScreen));
    expect(container.querySelector("progress")).toBeNull();
    expect(rowFor("Morning digest, On")).toBeTruthy();
    expect(listCalls()).toHaveLength(2);
  });

  it("pauses at once, saves once, keeps the row in place and updates the profile count", async () => {
    let save!: Deferred<unknown>;
    const updateRoutine = vi.fn(() => {
      save = deferred<unknown>();
      return save.promise;
    });
    profileRpc(async () => [digest(), report()], { updateRoutine });
    await render(createElement(RoutinesScreen));

    await act(async () => switchFor("Morning digest")!.click());
    expect(switchFor("Morning digest")!.checked).toBe(false);
    expect(rowTexts()).toEqual([
      "Morning digestEvery day at 7:30 AM, Paused",
      "Weekly reportEvery 2 hours at :43, Paused",
    ]);
    expect(updateRoutine).toHaveBeenCalledExactlyOnceWith({ routineId: "r1", active: false });

    // Pausing clears the next run; the row still stays first.
    await act(async () => save.resolve({ ...digest(), active: false, nextRunAt: null }));
    expect(rowTexts()[0]).toBe("Morning digestEvery day at 7:30 AM, Paused");
    expect(alert).not.toHaveBeenCalled();

    act(() => root.unmount());
    root = createRoot(container);
    profileRpc(() => new Promise(() => undefined));
    await render(createElement(BotProfile));
    expect(routinesRow().textContent).toBe("Routines0 on");
  });

  it("sends a save with the account and space of the tap", async () => {
    profileRpc(async () => [digest()], {
      updateRoutine: async () => ({ ...digest(), active: false }),
    });
    await render(createElement(RoutinesScreen));
    await act(async () => switchFor("Morning digest")!.click());
    expect(rpc).toHaveBeenCalledWith(
      "routines/update",
      { routineId: "r1", active: false },
      {
        requestContext: {
          apiBase: "https://api.example",
          headers: { "x-rakazo-space-id": "space-a" },
          sessionGeneration: session.generation,
        },
      },
    );
  });

  it("drops a save when the session changes between the tap and the send", async () => {
    let captured!: Deferred<unknown>;
    const updateRoutine = vi.fn(async () => ({ ...digest(), active: false }));
    profileRpc(async () => [digest()], { updateRoutine });
    await render(createElement(RoutinesScreen));
    requestContext.mockImplementationOnce(() => {
      captured = deferred<unknown>();
      return captured.promise;
    });

    await act(async () => switchFor("Morning digest")!.click());
    expect(switchFor("Morning digest")!.checked).toBe(false);
    session.generation += 1;
    await act(async () =>
      captured.resolve({ apiBase: "https://api.example", headers: {}, sessionGeneration: 0 }),
    );
    expect(updateRoutine).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it("writes only the latest of quick taps, one save at a time", async () => {
    const saves: Array<(row: unknown) => void> = [];
    const updateRoutine = vi.fn(
      ({ active }: { active: boolean }) =>
        new Promise((resolve) => saves.push(() => resolve({ ...digest(), active }))),
    );
    profileRpc(async () => [digest()], { updateRoutine });
    await render(createElement(RoutinesScreen));

    for (const checked of [false, true, false, true]) {
      await act(async () => switchFor("Morning digest")!.click());
      expect(switchFor("Morning digest")!.checked).toBe(checked);
    }
    expect(updateRoutine.mock.calls).toEqual([[{ routineId: "r1", active: false }]]);
    await act(async () => saves[0]!(undefined));
    expect(updateRoutine.mock.calls).toEqual([
      [{ routineId: "r1", active: false }],
      [{ routineId: "r1", active: true }],
    ]);
    expect(switchFor("Morning digest")!.checked).toBe(true);
    await act(async () => saves[1]!(undefined));
    expect(updateRoutine).toHaveBeenCalledTimes(2);
    expect(switchFor("Morning digest")!.checked).toBe(true);
  });

  it("moves a switch back and says so when its save fails", async () => {
    profileRpc(async () => [digest(), report()], {
      updateRoutine: async () => {
        throw new Error("This one-shot already ran.");
      },
    });
    await render(createElement(RoutinesScreen));

    await act(async () => switchFor("Weekly report")!.click());
    expect(switchFor("Weekly report")!.checked).toBe(false);
    expect(rowTexts()).toEqual([
      "Morning digestEvery day at 7:30 AM",
      "Weekly reportEvery 2 hours at :43, Paused",
    ]);
    expect(alert).toHaveBeenCalledExactlyOnceWith(
      "Could not update routine",
      "This one-shot already ran.",
    );
  });

  it("stays quiet about a failed save a newer tap replaced", async () => {
    const saves: Array<{ resolve: (row: unknown) => void; reject: (error: Error) => void }> = [];
    profileRpc(async () => [digest()], {
      updateRoutine: () => new Promise((resolve, reject) => saves.push({ resolve, reject })),
    });
    await render(createElement(RoutinesScreen));
    for (let tap = 0; tap < 3; tap += 1) {
      await act(async () => switchFor("Morning digest")!.click());
    }
    await act(async () => saves[0]!.reject(new Error("offline")));
    expect(alert).not.toHaveBeenCalled();
    expect(switchFor("Morning digest")!.checked).toBe(false);
    // The newer value is still written.
    expect(saves).toHaveLength(2);
    await act(async () => saves[1]!.resolve({ ...digest(), active: false }));
    expect(switchFor("Morning digest")!.checked).toBe(false);
    expect(alert).not.toHaveBeenCalled();
  });

  it("keeps a switch as tapped when a read that overlapped its save returns the old value", async () => {
    vi.useFakeTimers();
    const reads: Array<(rows: unknown) => void> = [];
    let save!: Deferred<unknown>;
    profileRpc(() => new Promise((resolve) => reads.push(resolve)), {
      updateRoutine: () => {
        save = deferred<unknown>();
        return save.promise;
      },
    });
    await render(createElement(RoutinesScreen));
    await act(async () => reads[0]!([digest()]));

    await routinesChanged();
    await act(async () => switchFor("Morning digest")!.click());
    await act(async () => save.resolve({ ...digest(), active: false }));
    await act(async () => reads[1]!([digest()]));
    expect(switchFor("Morning digest")!.checked).toBe(false);

    // The save restarts the interrupted read. A later signal supersedes that retry.
    expect(reads).toHaveLength(3);
    await routinesChanged();
    await act(async () => reads[3]!([{ ...digest(), active: true }]));
    await act(async () => reads[2]!([{ ...digest(), active: false }]));
    expect(switchFor("Morning digest")!.checked).toBe(true);
  });

  it("keeps the switch and delete for a routine only another member can change", async () => {
    profileRpc(async () => [{ ...digest(), editable: false }]);
    await render(createElement(RoutinesScreen));
    expect(switchFor("Morning digest")!.disabled).toBe(false);
    rowFor("Morning digest, On")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    expect(alert).toHaveBeenCalled();
  });

  it("asks before deleting and removes the row only once the server confirms", async () => {
    let remove!: Deferred<unknown>;
    const removeRoutine = vi.fn(() => {
      remove = deferred<unknown>();
      return remove.promise;
    });
    profileRpc(async () => [digest(), report()], { removeRoutine });
    await render(createElement(RoutinesScreen));

    rowFor("Morning digest, On")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    expect(alert).toHaveBeenCalledWith(
      'Delete "Morning digest"?',
      "This permanently deletes the routine and its run history.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Delete", style: "destructive", onPress: expect.any(Function) },
      ],
    );
    expect(removeRoutine).not.toHaveBeenCalled();
    const [, , buttons] = alert.mock.calls[0] as [string, string, Array<{ onPress?: () => void }>];
    await act(async () => buttons[1]!.onPress!());
    expect(removeRoutine).toHaveBeenCalledExactlyOnceWith({ routineId: "r1" });
    expect(rowFor("Morning digest, On")).toBeTruthy();

    // No second delete while one is in flight.
    rowFor("Weekly report, Off")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    expect(alert).toHaveBeenCalledTimes(1);

    await act(async () => remove.resolve({ ok: true }));
    expect(rowFor("Morning digest, On")).toBeNull();
    expect(rowFor("Weekly report, Off")).toBeTruthy();
  });

  const confirmDelete = async (label: string) => {
    alert.mockClear();
    rowFor(label)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    const [, , buttons] = alert.mock.calls[0] as [string, string, Array<{ onPress?: () => void }>];
    await act(async () => buttons[1]!.onPress!());
  };

  it("sends a delete with the account and space of the confirmation", async () => {
    profileRpc(async () => [digest(), report()], { removeRoutine: async () => ({ ok: true }) });
    await render(createElement(RoutinesScreen));
    await confirmDelete("Morning digest, On");
    expect(rpc).toHaveBeenCalledWith(
      "routines/remove",
      { routineId: "r1" },
      {
        requestContext: {
          apiBase: "https://api.example",
          headers: { "x-rakazo-space-id": "space-a" },
          sessionGeneration: session.generation,
        },
      },
    );
    expect(rowFor("Morning digest, On")).toBeNull();
  });

  it("drops a delete when the session changes between the confirmation and the send", async () => {
    const removeRoutine = vi.fn(async () => ({ ok: true }));
    profileRpc(async () => [digest(), report()], { removeRoutine });
    await render(createElement(RoutinesScreen));
    let captured!: Deferred<unknown>;
    requestContext.mockImplementationOnce(() => {
      captured = deferred<unknown>();
      return captured.promise;
    });
    await confirmDelete("Morning digest, On");
    session.generation += 1;
    await act(async () =>
      captured.resolve({ apiBase: "https://api.example", headers: {}, sessionGeneration: 0 }),
    );
    expect(removeRoutine).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it("names a routine without a name generically and keeps it when the delete fails", async () => {
    profileRpc(async () => [routine("r1", " ")], {
      removeRoutine: async () => {
        throw new Error("offline");
      },
    });
    await render(createElement(RoutinesScreen));
    rowFor(" , On")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    expect(alert.mock.calls[0]?.[0]).toBe("Delete this routine?");
    const [, , buttons] = alert.mock.calls[0] as [string, string, Array<{ onPress?: () => void }>];
    await act(async () => buttons[1]!.onPress!());
    expect(alert).toHaveBeenLastCalledWith("Could not delete routine", "offline");
    expect(rowFor(" , On")).toBeTruthy();
  });
});

describe("routine detail", () => {
  beforeEach(() => {
    params.current = { botId: "bot-fixture", botName: "Fixture", routineId: "r1" };
    profileRpc(async () => [routine("r1", "Morning digest")]);
  });

  it("hides Open conversation when opened from Profile", async () => {
    params.current.origin = "profile";
    await render(createElement(RoutineDetail));
    expect(container.textContent).toContain("Check the inbox");
    expect(container.textContent).not.toContain("Open conversation");
  });

  it("shows a routine the list already read without waiting, and still reads again", async () => {
    params.current = { botId: "bot-fixture", name: "Fixture" };
    await render(createElement(RoutinesScreen));
    act(() => root.unmount());
    root = createRoot(container);

    params.current = { botId: "bot-fixture", botName: "Fixture", routineId: "r1" };
    profileRpc(() => new Promise(() => undefined));
    await render(createElement(RoutineDetail));
    expect(container.querySelector("progress")).toBeNull();
    expect(container.textContent).toContain("Check the inbox");
    expect(listCalls()).toHaveLength(2);
  });

  it("reads again once a save running when it opened finishes", async () => {
    let save!: Deferred<unknown>;
    params.current = { botId: "bot-fixture", name: "Fixture" };
    profileRpc(async () => [routine("r1", "Morning digest"), routine("r2", "Weekly report")], {
      updateRoutine: () => {
        save = deferred<unknown>();
        return save.promise;
      },
    });
    await render(createElement(RoutinesScreen));
    await act(async () =>
      container
        .querySelector<HTMLInputElement>('input[aria-label="Active: Weekly report"]')!
        .click(),
    );
    act(() => root.unmount());
    root = createRoot(container);

    // The routine's prompt changed elsewhere; the read waits for the other routine's save.
    rpc.mockClear();
    profileRpc(
      async () => [
        routine("r1", "Morning digest", { prompt: "Check the inbox and the calendar" }),
        routine("r2", "Weekly report", { active: false }),
      ],
      {
        updateRoutine: () => {
          save = deferred<unknown>();
          return save.promise;
        },
      },
    );
    params.current = { botId: "bot-fixture", botName: "Fixture", routineId: "r1" };
    await render(createElement(RoutineDetail));
    expect(listCalls()).toHaveLength(0);

    await act(async () => save.resolve(routine("r2", "Weekly report", { active: false })));
    expect(listCalls()).toHaveLength(1);
    expect(container.textContent).toContain("Check the inbox and the calendar");
  });

  it("waits for a fresh read before calling a routine that isn't cached yet gone", async () => {
    // The bot's list was read earlier, before the routine was created elsewhere.
    params.current = { botId: "bot-fixture", name: "Fixture" };
    profileRpc(async () => []);
    await render(createElement(BotProfile));
    act(() => root.unmount());
    root = createRoot(container);
    // The detail opens after that read; on a fast machine both can fall in one millisecond.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 1);

    let load!: Deferred<unknown>;
    profileRpc(() => {
      load = deferred<unknown>();
      return load.promise;
    });
    params.current = { botId: "bot-fixture", botName: "Fixture", routineId: "r1" };
    await render(createElement(RoutineDetail));
    expect(container.textContent).not.toContain("This routine no longer exists");
    expect(container.querySelector("progress")).toBeTruthy();

    await act(async () => load.resolve([routine("r1", "Morning digest")]));
    expect(container.textContent).toContain("Check the inbox");
  });

  it("shows the load error, not a missing routine, when the fresh read fails", async () => {
    vi.useFakeTimers();
    params.current = { botId: "bot-fixture", name: "Fixture" };
    profileRpc(async () => []);
    await render(createElement(BotProfile));
    act(() => root.unmount());
    root = createRoot(container);

    profileRpc(async () => {
      throw new Error("offline");
    });
    params.current = { botId: "bot-fixture", botName: "Fixture", routineId: "r1" };
    await render(createElement(RoutineDetail));
    await act(async () => vi.advanceTimersByTimeAsync(ROUTINES_RETRY_MS));
    expect(container.textContent).toContain("offline");
    expect(container.textContent).not.toContain("This routine no longer exists");
  });

  it("says when the routine is gone", async () => {
    profileRpc(async () => [routine("r2", "Weekly report")]);
    await render(createElement(RoutineDetail));
    expect(container.textContent).toContain("This routine no longer exists");
  });

  it("opens the form only from Edit routine", async () => {
    await render(createElement(RoutineDetail));
    const field = 'input:not([aria-label="Active"])';
    expect(container.querySelector(field)).toBeNull();
    expect(container.textContent).not.toContain("Delete routine");
    await act(async () => button("Edit routine").click());
    expect(container.querySelector(field)).toBeTruthy();
    expect(container.textContent).toContain("Delete routine");
    expect(container.textContent).not.toContain("Run history");
  });

  it("opens the run history from its row", async () => {
    await render(createElement(RoutineDetail));
    button("Run history").click();
    expect(push).toHaveBeenCalledWith({
      pathname: "/routine-runs",
      params: { routineId: "r1", botName: "Fixture" },
    });
  });

  it("lists the routine's runs and opens a reply at its message", async () => {
    const run = {
      id: "run-1",
      botId: "bot-fixture",
      groupId: null,
      status: "completed",
      error: null,
      createdAt: "2026-01-02T12:00:00Z",
      startedAt: "2026-01-02T12:00:00Z",
      completedAt: "2026-01-02T12:01:22Z",
      messageId: "reply-1",
    };
    profileRpc(async () => [routine("r1", "Morning digest")], {
      history: async () => ({
        runs: [
          run,
          {
            ...run,
            id: "run-2",
            groupId: "group-1",
            messageId: "reply-2",
            lateSince: "2026-01-02T11:20:00Z",
          },
          {
            ...run,
            id: "run-3",
            status: "failed",
            error: "504: timed out",
            messageId: null,
            lateSince: "2026-01-02T09:00:00Z",
          },
        ],
        nextCursor: null,
      }),
    });
    await render(createElement(RoutineRuns));
    expect(container.textContent).not.toContain("1m 22s");
    expect(container.textContent).not.toContain("Done");
    expect(container.textContent).toContain("summary: 504: timed out");
    expect(container.textContent).not.toContain("Load older runs");
    const rows = [...container.querySelectorAll("button")].filter((node) =>
      node.textContent?.includes("Jan 2,"),
    );
    expect(rows).toHaveLength(3);
    // A late start is the row's detail, unless the row already explains a failure.
    expect(rows.map((row) => row.textContent?.includes("Started 40m late"))).toEqual([
      false,
      true,
      false,
    ]);
    expect(container.textContent).not.toContain("Started 3h late");
    rows[0]!.click();
    expect(push).toHaveBeenLastCalledWith({
      pathname: "/thread",
      params: { botId: "bot-fixture", messageId: "reply-1", name: "Fixture" },
    });
    rows[1]!.click();
    expect(push).toHaveBeenLastCalledWith({
      pathname: "/group-thread",
      params: { groupId: "group-1", messageId: "reply-2" },
    });
    await act(async () => rows[2]!.click());
    expect(container.querySelector("dialog")?.textContent).toBe("504: timed out");
  });

  it("loads older runs a page at a time", async () => {
    const run = {
      id: "run-1",
      botId: "bot-fixture",
      groupId: null,
      status: "completed",
      error: null,
      createdAt: "2026-01-02T12:00:00Z",
      startedAt: null,
      completedAt: null,
      messageId: null,
    };
    const cursor = { id: "run-1", createdAt: run.createdAt };
    const history = vi.fn(async (input: { before?: unknown }) =>
      input.before
        ? { runs: [run, { ...run, id: "run-2" }], nextCursor: null }
        : { runs: [run], nextCursor: cursor },
    );
    profileRpc(async () => [routine("r1", "Morning digest")], { history });
    await render(createElement(RoutineRuns));
    await act(async () => button("Load older runs").click());
    expect(history).toHaveBeenLastCalledWith({ routineId: "r1", before: cursor, limit: 20 });
    expect(container.textContent?.match(/Jan 2,/g)).toHaveLength(2);
    expect(container.textContent).not.toContain("Load older runs");
  });

  it("says when older runs could not load and keeps what is shown", async () => {
    const run = {
      id: "run-1",
      botId: "bot-fixture",
      groupId: null,
      status: "completed",
      error: null,
      createdAt: "2026-01-02T12:00:00Z",
      startedAt: null,
      completedAt: null,
      messageId: null,
    };
    const history = vi.fn(async (input: { before?: unknown }) => {
      if (input.before) throw new Error("offline");
      return { runs: [run], nextCursor: { id: "run-1", createdAt: run.createdAt } };
    });
    profileRpc(async () => [routine("r1", "Morning digest")], { history });
    await render(createElement(RoutineRuns));
    await act(async () => button("Load older runs").click());
    expect(container.textContent).toContain("Could not load run history");
    expect(container.textContent?.match(/Jan 2,/g)).toHaveLength(1);
    expect(container.textContent).toContain("Load older runs");
  });

  it("says when a routine has not run, and when its history could not load", async () => {
    await render(createElement(RoutineRuns));
    expect(container.textContent).toContain("No runs yet");
    act(() => root.unmount());
    root = createRoot(container);
    queryClient.clear();

    const history = vi.fn(async () => {
      throw new Error("offline");
    });
    profileRpc(async () => [routine("r1", "Morning digest")], { history });
    await render(createElement(RoutineRuns));
    expect(container.textContent).toContain("Could not load run history");
    history.mockImplementation(async () => ({ runs: [], nextCursor: null }) as never);
    await act(async () => button("Try again").click());
    expect(container.textContent).toContain("No runs yet");
  });

  it("offers Open conversation without the Profile origin", async () => {
    await render(createElement(RoutineDetail));
    button("Open conversation").click();
    expect(push).toHaveBeenCalledWith({
      pathname: "/thread",
      params: { botId: "bot-fixture", name: "Fixture" },
    });
  });
});

describe("artifacts opened for one bot", () => {
  beforeEach(() => {
    rpc.mockResolvedValue([
      { id: "other-bot", name: "Other", color: "c" },
      { id: "bot-fixture", name: "Fixture", color: "c" },
    ]);
    listSpaceArtifacts.mockResolvedValue({ items: [], nextCursor: null });
    params.current = { botId: "bot-fixture" };
  });

  it.each(["refresh", "pagination"])(
    "does not restore deleted files from a stale %s response",
    async (mode) => {
      const file = {
        id: "file-a",
        name: "report.md",
        botId: "bot-fixture",
        groupId: null,
        runId: null,
        description: null,
        mimeType: "text/markdown",
        size: 6,
        version: 1,
        versionCount: 1,
        createdAt: "2026-11-01T00:00:00.000Z",
      };
      const stale = deferred<{ items: (typeof file)[]; nextCursor: string | null }>();
      listSpaceArtifacts.mockResolvedValue({ items: [], nextCursor: "fresh-page" });
      listSpaceArtifacts.mockResolvedValueOnce({ items: [file], nextCursor: "page-2" });
      listSpaceArtifacts.mockReturnValueOnce(stale.promise);
      removeArtifact.mockResolvedValue(undefined);
      await render(createElement(ArtifactsScreen));
      await act(async () => button(mode === "refresh" ? "Refresh files" : "End of list").click());
      act(() =>
        button("report.md").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
      );
      await act(async () =>
        alert.mock.lastCall?.[2]
          .find((action: { style?: string }) => action.style === "destructive")
          .onPress(),
      );
      expect(removeArtifact).toHaveBeenCalledWith("file-a");
      expect(container.textContent).not.toContain("report.md");
      await act(async () => stale.resolve({ items: [file], nextCursor: "stale-page" }));
      expect(container.textContent).not.toContain("report.md");
      expect(listSpaceArtifacts).toHaveBeenLastCalledWith({
        botId: "bot-fixture",
        madeByBots: false,
        limit: 30,
      });
      await act(async () => button("End of list").click());
      expect(listSpaceArtifacts).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: "fresh-page" }),
      );
    },
  );

  it.each([false, true])(
    "blocks pagination during deletion refresh and resumes search (%s)",
    async (search) => {
      const file = {
        id: "file-a",
        name: "report.md",
        botId: "bot-fixture",
        groupId: null,
        runId: null,
        description: null,
        mimeType: "text/markdown",
        size: 6,
        version: 1,
        versionCount: 1,
        createdAt: "2026-11-01T00:00:00.000Z",
      };
      const fresh = deferred<{ items: (typeof file)[]; nextCursor: string | null }>();
      listSpaceArtifacts.mockResolvedValueOnce({ items: [file], nextCursor: "old-page" });
      listSpaceArtifacts.mockReturnValueOnce(fresh.promise);
      removeArtifact.mockResolvedValueOnce(undefined);
      await render(createElement(ArtifactsScreen));
      act(() =>
        button("report.md").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
      );
      await act(async () =>
        alert.mock.lastCall?.[2]
          .find((action: { style?: string }) => action.style === "destructive")
          .onPress(),
      );
      if (search) {
        act(() => screen.search?.onChangeText({ nativeEvent: { text: "nothing-matches" } }));
      }
      await act(async () => button("End of list").click());
      expect(listSpaceArtifacts).toHaveBeenCalledTimes(2);
      listSpaceArtifacts.mockResolvedValueOnce({ items: [], nextCursor: null });
      await act(async () => fresh.resolve({ items: [], nextCursor: "old-page" }));
      await act(async () => button("End of list").click());
      expect(listSpaceArtifacts).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: "old-page" }),
      );
    },
  );

  it("keeps a failed deletion's file and allows the pending refresh to finish", async () => {
    const file = {
      id: "file-a",
      name: "report.md",
      botId: "bot-fixture",
      groupId: null,
      runId: null,
      description: null,
      mimeType: "text/markdown",
      size: 6,
      version: 1,
      versionCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
    };
    const stale = deferred<{ items: (typeof file)[]; nextCursor: null }>();
    listSpaceArtifacts.mockResolvedValueOnce({ items: [file], nextCursor: null });
    listSpaceArtifacts.mockReturnValueOnce(stale.promise);
    removeArtifact.mockRejectedValueOnce(new Error("Deletion failed"));
    await render(createElement(ArtifactsScreen));
    await act(async () => button("Refresh files").click());
    act(() => button("report.md").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    await act(async () =>
      alert.mock.lastCall?.[2]
        .find((action: { style?: string }) => action.style === "destructive")
        .onPress(),
    );
    expect(alert.mock.lastCall?.[0]).toBe("Could not delete this artifact");
    await act(async () =>
      stale.resolve({ items: [{ ...file, name: "updated.md" }], nextCursor: null }),
    );
    expect(container.textContent).toContain("updated.md");
    expect(listSpaceArtifacts).toHaveBeenCalledTimes(2);
  });

  it("reloads the current filter when deletion finishes after a filter change", async () => {
    const file = {
      id: "file-a",
      name: "report.md",
      botId: "bot-fixture",
      groupId: null,
      runId: null,
      description: null,
      mimeType: "text/markdown",
      size: 6,
      version: 1,
      versionCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
    };
    const deletion = deferred<void>();
    const stale = deferred<{ items: (typeof file)[]; nextCursor: null }>();
    listSpaceArtifacts.mockResolvedValue({ items: [], nextCursor: null });
    listSpaceArtifacts.mockResolvedValueOnce({ items: [file], nextCursor: null });
    listSpaceArtifacts.mockReturnValueOnce(stale.promise);
    removeArtifact.mockReturnValueOnce(deletion.promise);
    await render(createElement(ArtifactsScreen));
    act(() => button("report.md").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    await act(async () =>
      alert.mock.lastCall?.[2]
        .find((action: { style?: string }) => action.style === "destructive")
        .onPress(),
    );
    await act(async () => button("Other").click());
    await act(async () => deletion.resolve());
    expect(listSpaceArtifacts).toHaveBeenLastCalledWith({
      botId: "other-bot",
      madeByBots: false,
      limit: 30,
    });
    await act(async () => stale.resolve({ items: [file], nextCursor: null }));
    expect(container.textContent).not.toContain("report.md");
    expect(container.textContent).toContain("No artifacts yet");
  });

  it("shows an error when the deletion refresh supersedes a filter load and fails", async () => {
    const file = {
      id: "file-a",
      name: "report.md",
      botId: "bot-fixture",
      groupId: null,
      runId: null,
      description: null,
      mimeType: "text/markdown",
      size: 6,
      version: 1,
      versionCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
    };
    const deletion = deferred<void>();
    const stale = deferred<{ items: (typeof file)[]; nextCursor: null }>();
    listSpaceArtifacts.mockResolvedValue({ items: [], nextCursor: null });
    listSpaceArtifacts.mockResolvedValueOnce({ items: [file], nextCursor: null });
    listSpaceArtifacts.mockReturnValueOnce(stale.promise);
    listSpaceArtifacts.mockRejectedValueOnce(new Error("Could not load artifacts."));
    removeArtifact.mockReturnValueOnce(deletion.promise);
    await render(createElement(ArtifactsScreen));
    act(() => button("report.md").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    await act(async () =>
      alert.mock.lastCall?.[2]
        .find((action: { style?: string }) => action.style === "destructive")
        .onPress(),
    );
    await act(async () => button("Other").click());
    await act(async () => deletion.resolve());
    expect(listSpaceArtifacts).toHaveBeenLastCalledWith({
      botId: "other-bot",
      madeByBots: false,
      limit: 30,
    });
    await act(async () => stale.resolve({ items: [file], nextCursor: null }));
    expect(container.textContent).not.toContain("report.md");
    expect(container.querySelector("progress")).toBeNull();
    expect(container.textContent).toContain("Could not load artifacts.");
    await act(async () => button("Refresh files").click());
    expect(container.textContent).toContain("No artifacts yet");
    expect(container.textContent).not.toContain("Could not load artifacts.");
  });

  it.each(["focus", "live"])("keeps displayed files when a %s refresh fails", async (source) => {
    const file = {
      id: "file-a",
      name: "report.md",
      botId: "bot-fixture",
      groupId: null,
      runId: null,
      description: null,
      mimeType: "text/markdown",
      size: 6,
      version: 1,
      versionCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
    };
    listSpaceArtifacts.mockResolvedValueOnce({ items: [file], nextCursor: null });
    listSpaceArtifacts.mockRejectedValueOnce(new Error("Could not load artifacts."));
    await render(createElement(ArtifactsScreen));
    const effects = source === "focus" ? focus : (spaceChangeListeners.get("artifacts") ?? []);
    await act(async () => {
      await Promise.all([...effects].map((effect) => effect()));
    });
    expect(listSpaceArtifacts).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("report.md");
    expect(container.textContent).not.toContain("Could not load artifacts.");
    expect(container.querySelector("progress")).toBeNull();
  });

  it("shows a failed pull-to-refresh above the displayed files until a read succeeds", async () => {
    const file = {
      id: "file-a",
      name: "report.md",
      botId: "bot-fixture",
      groupId: null,
      runId: null,
      description: null,
      mimeType: "text/markdown",
      size: 6,
      version: 1,
      versionCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
    };
    listSpaceArtifacts.mockResolvedValueOnce({ items: [file], nextCursor: null });
    listSpaceArtifacts.mockRejectedValueOnce(new Error("Could not load artifacts."));
    listSpaceArtifacts.mockRejectedValueOnce(new Error("Background read failed."));
    listSpaceArtifacts.mockResolvedValueOnce({ items: [file], nextCursor: null });
    await render(createElement(ArtifactsScreen));
    await act(async () => button("Refresh files").click());
    expect(container.textContent).toContain("report.md");
    expect(container.textContent).toContain("Could not load artifacts.");
    await act(async () => {
      for (const listener of spaceChangeListeners.get("artifacts") ?? []) await listener();
    });
    expect(container.textContent).toContain("Could not load artifacts.");
    expect(container.textContent).not.toContain("Background read failed.");
    await act(async () => button("Refresh files").click());
    expect(container.textContent).toContain("report.md");
    expect(container.textContent).not.toContain("Could not load artifacts.");
  });

  it("shows a pull failure when a live read supersedes the pull and also fails", async () => {
    const file = {
      id: "file-a",
      name: "report.md",
      botId: "bot-fixture",
      groupId: null,
      runId: null,
      description: null,
      mimeType: "text/markdown",
      size: 6,
      version: 1,
      versionCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
    };
    const pull = deferred<never>();
    listSpaceArtifacts.mockResolvedValueOnce({ items: [file], nextCursor: null });
    listSpaceArtifacts.mockReturnValueOnce(pull.promise);
    listSpaceArtifacts.mockRejectedValueOnce(new Error("Could not load artifacts."));
    await render(createElement(ArtifactsScreen));
    act(() => button("Refresh files").click());
    await act(async () => {
      for (const listener of spaceChangeListeners.get("artifacts") ?? []) await listener();
    });
    await act(async () => pull.reject(new Error("Pull failed.")));
    expect(container.textContent).toContain("report.md");
    expect(container.textContent).toContain("Could not load artifacts.");
  });

  it("loads only the profile bot's artifacts initially", async () => {
    await render(createElement(ArtifactsScreen));
    expect(listSpaceArtifacts).toHaveBeenCalledTimes(1);
    expect(listSpaceArtifacts).toHaveBeenCalledWith({
      botId: "bot-fixture",
      madeByBots: false,
      limit: 30,
    });
  });

  it("lists only what bots made while Made by bots is chosen", async () => {
    await render(createElement(ArtifactsScreen));
    expect(container.textContent).toContain("No artifacts yet");
    await act(async () => button("Made by bots").click());
    expect(listSpaceArtifacts).toHaveBeenLastCalledWith({
      botId: "bot-fixture",
      madeByBots: true,
      limit: 30,
    });
    expect(container.textContent).toContain("No matching artifacts");
    expect(container.textContent).not.toContain("No artifacts yet");
    await act(async () => button("All files").click());
    expect(listSpaceArtifacts).toHaveBeenLastCalledWith({
      botId: "bot-fixture",
      madeByBots: false,
      limit: 30,
    });
    expect(container.textContent).toContain("No artifacts yet");
  });

  it("keeps Made by bots during pagination, live refresh, and focus", async () => {
    const file = (id: string, name: string) => ({
      id,
      name,
      botId: "bot-fixture",
      groupId: null,
      runId: `run-${id}`,
      description: null,
      mimeType: "text/markdown",
      size: 6,
      version: 1,
      versionCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    listSpaceArtifacts.mockImplementation(
      async (input: { madeByBots?: boolean; cursor?: string }) =>
        !input.madeByBots
          ? { items: [], nextCursor: null }
          : input.cursor
            ? { items: [file("b", "second-report.md")], nextCursor: null }
            : { items: [file("a", "first-report.md")], nextCursor: "page-2" },
    );
    await render(createElement(ArtifactsScreen));
    await act(async () => button("Made by bots").click());
    expect(container.textContent).toContain("first-report.md");

    await act(async () => button("End of list").click());
    expect(listSpaceArtifacts).toHaveBeenLastCalledWith({
      botId: "bot-fixture",
      madeByBots: true,
      cursor: "page-2",
      limit: 30,
    });
    expect(container.textContent).toContain("first-report.md");
    expect(container.textContent).toContain("second-report.md");

    const readsBeforeSignal = listSpaceArtifacts.mock.calls.length;
    await act(async () => {
      for (const listener of spaceChangeListeners.get("meetings") ?? []) await listener();
    });
    expect(listSpaceArtifacts).toHaveBeenCalledTimes(readsBeforeSignal);
    await act(async () => {
      for (const listener of spaceChangeListeners.get("artifacts") ?? []) await listener();
    });
    expect(listSpaceArtifacts.mock.calls.slice(readsBeforeSignal)).toEqual([
      [{ botId: "bot-fixture", madeByBots: true, limit: 30 }],
      [{ botId: "bot-fixture", madeByBots: true, limit: 30, cursor: "page-2" }],
    ]);
    expect(container.textContent).toContain("first-report.md");
    expect(container.textContent).toContain("second-report.md");

    await act(async () => {
      for (const effect of focus) effect();
    });
    expect(listSpaceArtifacts).toHaveBeenLastCalledWith({
      botId: "bot-fixture",
      madeByBots: true,
      limit: 30,
    });
    expect(container.textContent).not.toContain("second-report.md");

    const readsAfterFocus = listSpaceArtifacts.mock.calls.length;
    await act(async () => {
      for (const listener of spaceChangeListeners.get("artifacts") ?? []) await listener();
    });
    expect(listSpaceArtifacts.mock.calls.slice(readsAfterFocus)).toEqual([
      [{ botId: "bot-fixture", madeByBots: true, limit: 30 }],
    ]);
  });

  it("never pages the new filter with the old filter's cursor", async () => {
    const file = (id: string, name: string, runId: string | null) => ({
      id,
      name,
      botId: "bot-fixture",
      groupId: null,
      runId,
      description: null,
      mimeType: "text/markdown",
      size: 6,
      version: 1,
      versionCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    listSpaceArtifacts.mockImplementation(
      async (input: { madeByBots?: boolean; cursor?: string }) => {
        if (input.cursor) throw new Error("page 2 failed");
        return input.madeByBots
          ? { items: [file("a", "report.md", "run-a")], nextCursor: null }
          : { items: [file("u", "my-upload.txt", null)], nextCursor: "all-files-2" };
      },
    );
    await render(createElement(ArtifactsScreen));
    await act(async () =>
      screen.search?.onChangeText({ nativeEvent: { text: "nothing-matches" } }),
    );
    expect(listSpaceArtifacts).toHaveBeenLastCalledWith(
      expect.objectContaining({ madeByBots: false, cursor: "all-files-2" }),
    );
    screen.endOnLayout = true;
    try {
      await act(async () => button("Made by bots").click());
    } finally {
      screen.endOnLayout = false;
    }
    const crossed = listSpaceArtifacts.mock.calls.filter(
      ([input]) => input.madeByBots === true && input.cursor !== undefined,
    );
    expect(crossed).toEqual([]);
  });

  it("never pages another bot with the previous bot's cursor", async () => {
    const file = (id: string, name: string, runId: string | null) => ({
      id,
      name,
      botId: "bot-fixture",
      groupId: null,
      runId,
      description: null,
      mimeType: "text/markdown",
      size: 6,
      version: 1,
      versionCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    listSpaceArtifacts.mockImplementation(async (input: { botId?: string; cursor?: string }) => {
      if (input.cursor) throw new Error("page 2 failed");
      return input.botId === "bot-fixture"
        ? { items: [file("u", "my-upload.txt", null)], nextCursor: "fixture-2" }
        : { items: [file("o", "other.txt", null)], nextCursor: null };
    });
    await render(createElement(ArtifactsScreen));
    await act(async () =>
      screen.search?.onChangeText({ nativeEvent: { text: "nothing-matches" } }),
    );
    expect(listSpaceArtifacts).toHaveBeenLastCalledWith(
      expect.objectContaining({ botId: "bot-fixture", cursor: "fixture-2" }),
    );
    screen.endOnLayout = true;
    try {
      await act(async () => button("Other").click());
    } finally {
      screen.endOnLayout = false;
    }
    const crossed = listSpaceArtifacts.mock.calls.filter(
      ([input]) => input.botId !== "bot-fixture" && input.cursor !== undefined,
    );
    expect(crossed).toEqual([]);
  });

  for (const label of ["Fixture", "All files"]) {
    it(`keeps paging after tapping the already chosen ${label}`, async () => {
      listSpaceArtifacts.mockImplementation(async (input: { cursor?: string }) => ({
        items: [
          {
            id: input.cursor ? "b" : "a",
            name: input.cursor ? "second.md" : "first.md",
            botId: "bot-fixture",
            groupId: null,
            runId: null,
            description: null,
            mimeType: "text/markdown",
            size: 6,
            version: 1,
            versionCount: 1,
            createdAt: "2026-11-01T00:00:00.000Z",
          },
        ],
        nextCursor: input.cursor ? null : "page-2",
      }));
      await render(createElement(ArtifactsScreen));
      expect(container.textContent).toContain("first.md");
      await act(async () => button(label).click());
      await act(async () => button("End of list").click());
      expect(container.textContent).toContain("second.md");
    });
  }

  it.each(["live", "filter"])(
    "allows a new pull once the superseding %s read finishes",
    async (source) => {
      const pull = deferred<never>();
      await render(createElement(ArtifactsScreen));
      listSpaceArtifacts.mockReturnValueOnce(pull.promise);
      act(() => button("Refresh files").click());
      await act(async () => {
        if (source === "filter") button("Other").click();
        else {
          for (const listener of spaceChangeListeners.get("artifacts") ?? []) await listener();
        }
      });
      const reads = listSpaceArtifacts.mock.calls.length;
      await act(async () => button("Refresh files").click());
      await act(async () => pull.reject(new Error("Superseded")));
      expect(listSpaceArtifacts).toHaveBeenCalledTimes(reads + 1);
    },
  );

  it("keeps reporting pull failures across consecutive live reads", async () => {
    const pull = deferred<never>();
    const firstLive = deferred<never>();
    await render(createElement(ArtifactsScreen));
    listSpaceArtifacts.mockReturnValueOnce(pull.promise);
    listSpaceArtifacts.mockReturnValueOnce(firstLive.promise);
    listSpaceArtifacts.mockRejectedValueOnce(new Error("Could not load artifacts."));
    act(() => button("Refresh files").click());
    act(() => {
      for (const listener of spaceChangeListeners.get("artifacts") ?? []) void listener();
    });
    await act(async () => pull.reject(new Error("Superseded")));
    await act(async () => {
      for (const listener of spaceChangeListeners.get("artifacts") ?? []) await listener();
    });
    await act(async () => firstLive.reject(new Error("Superseded")));
    expect(container.textContent).toContain("Could not load artifacts.");
  });
});
