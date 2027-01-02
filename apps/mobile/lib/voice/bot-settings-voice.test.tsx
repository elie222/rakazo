// @vitest-environment ctrl-dom

import { BOT_COLORS, BOT_SETTINGS_SECTIONS } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { notifyManager } from "@tanstack/react-query";
import * as Notifications from "expo-notifications";
import type { ComponentProps, ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BotSettingsScreen from "../../app/bot-settings";
import { MenuPicker } from "../../components/ui/menu-picker";
import { headerButton } from "../navigation/screen-header.test-support";
import { afterChatNotifyChange } from "../notifications/live-notifications";
import { queryClient } from "../query/query";

const mocks = vi.hoisted(() => ({
  instructions: "",
  description: "",
  crossSpaceCommunication: false,
  autoSpeak: false,
  dailyCheckIns: undefined as boolean | undefined,
  fleetManagement: false,
  avatarSet: undefined as "organic" | "rakazo" | undefined,
  focus: undefined as string | undefined,
  os: "ios",
  work: [] as unknown[],
  history: [] as unknown[],
  share: vi.fn(),
  docs: [] as unknown[],
  fill: "light-fill",
  deviceVoices: vi.fn(),
  voiceForBot: vi.fn(),
  setVoiceForBot: vi.fn(),
  rpc: vi.fn(),
  saved: {} as Record<string, unknown>,
  loadBot: vi.fn(),
  back: vi.fn(),
  push: vi.fn(),
  stopVoicePlayback: vi.fn(),
  stop: vi.fn(),
  speak: vi.fn(),
  alert: vi.fn(),
  prompt: vi.fn(),
  layouts: new WeakMap<
    HTMLElement,
    (event: { nativeEvent: { layout: { width: number } } }) => void
  >(),
}));
const offered = [
  { identifier: "voice-a", name: "Alice", language: "en-US" },
  { identifier: "voice-b", name: "Beth", language: "en-GB" },
];

vi.mock("../layout/side-insets", () => ({
  useSideInsets: () => ({}),
  useSheetPadding: () => ({}),
}));
vi.mock("./bot-voices", () => ({
  voiceLabel: (voice: { language: string; name: string }) => `${voice.name} (${voice.language})`,
  deviceVoices: mocks.deviceVoices,
  voiceForBot: mocks.voiceForBot,
  setVoiceForBot: mocks.setVoiceForBot,
}));
vi.mock("./device-voice", () => ({ loadDeviceVoiceEnabled: async () => true }));
vi.mock("./voice", () => ({ stopVoicePlayback: mocks.stopVoicePlayback }));
vi.mock("expo-speech", () => ({ stop: mocks.stop, speak: mocks.speak }));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://api.example.test",
  selectedSpaceId: () => "space-a",
  captureApiRequestContext: async () => ({
    apiBase: "https://api.example.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space-a" },
  }),
  rpc: async (procedure: string, input?: unknown) => {
    if (procedure === "bots/update") {
      const answer = await mocks.rpc(procedure, input);
      // The server keeps what a write saved, so the next read returns it.
      const {
        botId: _botId,
        expectedInstructions: _expected,
        ...saved
      } = input as object & {
        botId: string;
        expectedInstructions?: string;
      };
      Object.assign(mocks.saved, saved);
      return answer;
    }
    if (
      [
        "bots/distribute",
        "bots/setComputer",
        "scratchpad/create",
        "scratchpad/update",
        "bots/restoreInstructions",
        "export/bot",
        "threads/clear",
      ].includes(procedure)
    )
      return mocks.rpc(procedure, input);
    if (procedure === "bots/getAccess")
      return {
        access: "space",
        members: [],
        spaceMembers: [],
        updatedAt: "revision",
        organizationSharing: {
          spaceName: "Support",
          people: [{ userId: "colleague", name: "Alex", email: "alex@example.com" }],
        },
      };
    if (procedure === "bots/get") {
      await mocks.loadBot();
      return {
        id: "bot-fixture",
        threadId: "thread-fixture",
        name: "Fixture",
        title: "",
        instructions: mocks.instructions,
        description: mocks.description,
        instructionHistory: mocks.history,
        color: BOT_COLORS[0],
        avatarSet: mocks.avatarSet,
        autoSpeak: mocks.autoSpeak,
        computerMode: "team",
        conversationMode: "shared",
        dailyCheckIns: mocks.dailyCheckIns,
        fleetManagement: mocks.fleetManagement,
        crossSpaceCommunication: mocks.crossSpaceCommunication,
        ...mocks.saved,
      };
    }
    if (procedure === "scratchpad/list") return mocks.work;
    if (procedure === "memory/list") return mocks.docs;
    if (procedure === "me") return {};
    return [];
  },
}));
// Cache updates reach the screen inside act instead of on a later timer.
notifyManager.setScheduler((callback) => callback());
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../api/session", () => ({
  loadSessionToken: async () => "token",
  currentSessionGeneration: () => 1,
}));
vi.mock("../notifications/live-notifications", { spy: true });
vi.mock("expo-modules-core", () => ({ requireNativeModule: vi.fn() }));
vi.mock("expo-notifications", () => ({
  getPresentedNotificationsAsync: vi.fn(async () => []),
  dismissNotificationAsync: vi.fn(async () => undefined),
}));
vi.mock("../navigation/screen-header", () => import("../navigation/screen-header.test-support"));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useNavigation: () => ({}),
  useRouter: () => ({ back: mocks.back, push: mocks.push }),
  useLocalSearchParams: () => ({ botId: "bot-fixture", focus: mocks.focus }),
  useFocusEffect: (effect: () => (() => void) | undefined) => useEffect(effect, [effect]),
}));
vi.mock("react-native", () => {
  const view = ({
    children,
    style,
    accessibilityLabel,
    accessibilityRole,
    accessibilityValue,
    onLayout,
  }: {
    children?: ReactNode;
    style?: unknown;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityValue?: { text: string };
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  }) =>
    createElement(
      "div",
      {
        "data-style": JSON.stringify(style),
        "aria-label": accessibilityLabel,
        role: accessibilityRole,
        "aria-valuetext": accessibilityValue?.text,
        ref: (element: HTMLElement | null) => {
          if (element && onLayout) mocks.layouts.set(element, onLayout);
        },
      },
      children,
    );
  return {
    Alert: { alert: mocks.alert, prompt: mocks.prompt },
    I18nManager: { isRTL: false },
    Share: { share: mocks.share },
    Platform: {
      get OS() {
        return mocks.os;
      },
    },
    useWindowDimensions: () => ({ fontScale: 1 }),
    StyleSheet: { create: (styles: unknown) => styles },
    Modal: view,
    ScrollView: view,
    View: view,
    Text: ({
      children,
      style,
      accessibilityRole,
      allowFontScaling,
    }: {
      children?: ReactNode;
      style: unknown;
      accessibilityRole?: string;
      allowFontScaling?: boolean;
    }) =>
      createElement(
        "span",
        {
          "data-style": JSON.stringify(style),
          role: accessibilityRole,
          "data-font-scaling": allowFontScaling ?? true,
        },
        children,
      ),
    TextInput: ({
      style,
      accessibilityLabel,
      placeholder,
      multiline,
      value,
      onChangeText,
      scrollEnabled,
      editable,
    }: {
      value: string;
      onChangeText?: (value: string) => void;
      scrollEnabled?: boolean;
      editable?: boolean;
      style?: unknown;
      accessibilityLabel?: string;
      placeholder?: string;
      multiline?: boolean;
    }) =>
      createElement("textarea", {
        value,
        disabled: editable === false,
        onChange: () => undefined,
        onInput: (event: { currentTarget: HTMLTextAreaElement }) =>
          onChangeText?.(event.currentTarget.value),
        "data-scroll-enabled": scrollEnabled,
        "data-style": JSON.stringify(style),
        "aria-label": accessibilityLabel,
        "aria-multiline": multiline,
        placeholder,
      }),
    Pressable: ({
      children,
      onPress,
      accessibilityLabel,
      accessibilityHint,
      accessibilityRole,
      accessibilityState,
      style,
      hitSlop,
    }: {
      children?: ReactNode;
      onPress: () => void;
      accessibilityLabel?: string;
      accessibilityHint?: string;
      accessibilityRole?: string;
      accessibilityState?: { expanded?: boolean };
      style?: unknown;
      hitSlop?: number;
    }) =>
      createElement(
        "button",
        {
          type: "button",
          onClick: onPress,
          "aria-label": accessibilityLabel,
          "data-hint": accessibilityHint,
          role: accessibilityRole,
          "aria-expanded": accessibilityState?.expanded,
          "data-style": JSON.stringify(style),
          "data-hit-slop": hitSlop,
        },
        children,
      ),
  };
});
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../native/native", () => ({
  native: {
    secondaryLabel: "muted",
    tertiaryLabel: "muted",
    get fill() {
      return mocks.fill;
    },
  },
  useMobileTokens: () => ({ mutedForeground: "muted", foreground: "ink", destructive: "error" }),
  useResolvedAppearance: () => "light",
  useThemedStyles: (createStyles: () => unknown) => createStyles(),
}));
vi.mock("../../components/bots/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => createElement("button", { type: "button", onClick: onPress, disabled }, label),
}));
vi.mock("../../components/native/native-switch", () => ({
  NativeSwitch: ({
    accessibilityLabel,
    onValueChange,
    value,
    disabled,
  }: {
    accessibilityLabel: string;
    onValueChange: (value: boolean) => void;
    value: boolean;
    disabled?: boolean;
  }) =>
    createElement("button", {
      type: "button",
      "aria-label": accessibilityLabel,
      role: "switch",
      "aria-checked": value,
      disabled,
      onClick: () => onValueChange(!value),
    }),
}));
vi.mock("../../components/native/native-segmented-control", () => ({
  NativeSegmentedControl: () => null,
}));
vi.mock("../../components/native/native-symbol", () => ({
  NativeSymbol: ({ ios, android }: { ios: string; android: string }) =>
    createElement("i", { "data-ios": ios, "data-android": android }),
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    title,
    actions,
    onPressAction,
    children,
    style,
  }: {
    title: string;
    actions: { id: string; title: string; state: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children: ReactNode;
    style?: unknown;
  }) =>
    createElement(
      "section",
      { "data-menu": title, "data-style": JSON.stringify(style) },
      children,
      ...actions.map((action) =>
        createElement(
          "button",
          {
            type: "button",
            key: action.id,
            "data-state": action.state,
            onClick: () => onPressAction({ nativeEvent: { event: action.id } }),
          },
          action.title,
        ),
      ),
    ),
}));

describe("bot settings device voice menu", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => {
    queryClient.clear();
    mocks.saved = {};
    mocks.crossSpaceCommunication = false;
    mocks.autoSpeak = false;
    mocks.dailyCheckIns = undefined;
    mocks.fleetManagement = false;
    mocks.avatarSet = undefined;
    vi.clearAllMocks();
    mocks.loadBot.mockReset();
    vi.mocked(Notifications.getPresentedNotificationsAsync).mockResolvedValue([]);
    mocks.focus = undefined;
    mocks.instructions = "";
    mocks.description = "";
    mocks.os = "ios";
    mocks.work = [];
    mocks.history = [];
    mocks.docs = [];
    mocks.fill = "light-fill";
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.deviceVoices.mockResolvedValue(offered);
    mocks.voiceForBot.mockResolvedValue("voice-a");
    mocks.setVoiceForBot.mockResolvedValue(undefined);
    mocks.stop.mockResolvedValue(undefined);
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  const expand = async () =>
    act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Advanced"]')!.click());
  const render = async () => {
    await act(async () => root.render(<BotSettingsScreen />));
    await expand();
  };
  const menu = () => container.querySelector('[data-menu="Device voice"]');

  it("adds a colleague only after confirming the Space and email", async () => {
    mocks.saved = { canManageAccess: true, conversationMode: "private" };
    await render();
    const choice = container.querySelector<HTMLButtonElement>(
      '[data-menu="Organization members"] button[data-state]',
    );
    await act(async () => choice!.click());
    expect(mocks.rpc).not.toHaveBeenCalledWith("bots/distribute", expect.anything());
    const [title, , actions] = mocks.alert.mock.calls.at(-1)!;
    expect(title).toContain("alex@example.com");
    expect(title).toContain("Support");
    await act(async () => actions[1].onPress());
    expect(mocks.rpc).toHaveBeenCalledWith("bots/distribute", {
      botId: "bot-fixture",
      userId: "colleague",
      expectedUpdatedAt: "revision",
    });
  });

  it("hides retired switches at defaults and lets the user turn off bot management", async () => {
    mocks.crossSpaceCommunication = true;
    mocks.fleetManagement = true;
    await render();
    for (const label of [
      "Read replies aloud",
      "Daily check-ins on unfinished work",
      "Allow cross-space bot communication",
    ])
      expect(container.querySelector(`[aria-label="${label}"]`)).toBeNull();
    expect(container.textContent).toContain("Permissions");
    await act(async () =>
      [...container.querySelectorAll<HTMLElement>("button")]
        .find((node) => node.textContent === "Approval rules")!
        .click(),
    );
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/approvals",
      params: { botId: "bot-fixture", name: expect.any(String) },
    });
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Manage other bots"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("bots/update", {
      botId: "bot-fixture",
      fleetManagement: false,
    });
    expect(menu()).not.toBeNull();
  });

  it("does not offer Manage other bots until the bot has loaded", async () => {
    mocks.fleetManagement = false;
    const pending = deferred();
    mocks.loadBot.mockReturnValue(pending.promise);
    await render();
    expect(container.textContent).not.toContain("Permissions");
    expect(container.querySelector('[aria-label="Manage other bots"]')).toBeNull();
    expect(mocks.rpc).not.toHaveBeenCalled();
    await act(async () => pending.resolve());
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Manage other bots"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("waits for the private primary bot to save before allowing opt-in", async () => {
    mocks.saved = {
      conversationMode: "private",
      canBePrimary: true,
      isPrimary: false,
      proactiveEnabled: false,
    };
    mocks.dailyCheckIns = false;
    await render();
    expect(container.querySelector('[aria-label="Daily check-ins on unfinished work"]')).toBeNull();
    const save = deferred();
    mocks.rpc.mockReturnValueOnce(save.promise);
    const primary = container.querySelector<HTMLButtonElement>('[aria-label="Primary bot"]')!;
    await act(async () => primary.click());
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="Proactive suggestions"]',
    )!;
    expect(toggle.disabled).toBe(true);
    mocks.saved = { ...mocks.saved, isPrimary: true };
    await act(async () => save.resolve());
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    expect(mocks.rpc).toHaveBeenCalledWith("bots/update", {
      botId: "bot-fixture",
      proactiveEnabled: true,
    });
  });

  it("hides Conversations and Share in a solo space", async () => {
    mocks.saved = {
      conversationMode: "shared",
      canChangeConversationMode: true,
      canManageAccess: true,
      spaceShared: false,
    };
    await render();
    expect(container.textContent).not.toContain("Conversations");
    expect(container.textContent).not.toContain("Who can use");
  });

  it("keeps a turned-off daily check-ins switch so it can be turned back on", async () => {
    mocks.dailyCheckIns = false;
    await render();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="Daily check-ins on unfinished work"]',
    )!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    expect(mocks.rpc).toHaveBeenCalledWith("bots/update", {
      botId: "bot-fixture",
      dailyCheckIns: true,
    });
    expect(
      container.querySelector('[aria-label="Daily check-ins on unfinished work"]'),
    ).not.toBeNull();
  });

  it("loads and saves a turned-off cross-space communication switch", async () => {
    await render();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="Allow cross-space bot communication"]',
    )!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    expect(mocks.rpc).toHaveBeenCalledWith("bots/update", {
      botId: "bot-fixture",
      crossSpaceCommunication: true,
    });
  });

  it.each(["ios", "android"])(
    "uses muted section disclosure and nonrepeating labels on %s",
    async (os) => {
      mocks.os = os;
      await act(async () => root.render(<BotSettingsScreen />));
      const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Advanced"]')!;
      expect(trigger.getAttribute("role")).toBe("button");
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(JSON.parse(trigger.dataset.style!)).toMatchObject({ minHeight: 44 });
      expect(JSON.parse(trigger.dataset.style!)).not.toHaveProperty("backgroundColor");
      expect(JSON.parse(trigger.querySelector("span")!.dataset.style!)).toMatchObject({
        color: "muted",
        fontSize: 14,
      });
      const heading = [...container.querySelectorAll('[role="header"]')].find(
        (node) => node.textContent === "Notifications",
      )!;
      expect(heading).toBeDefined();
      expect(JSON.parse((heading.parentElement as HTMLElement).dataset.style!)).toMatchObject({
        gap: 7,
      });
      expect(
        container.querySelector('[role="switch"][aria-label="When it finishes or needs input"]'),
      ).not.toBeNull();
      await expand();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      const model = container.querySelector('[data-menu="Model"]')!;
      expect([...model.querySelectorAll("span")].some((node) => node.textContent === "Model")).toBe(
        false,
      );
      expect(model.querySelector('[aria-label="Model"]')).not.toBeNull();
      await expand();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    },
  );

  it("adds work from the native prompt and completes it with a leading checkbox", async () => {
    mocks.work = [{ id: "first", title: "First task", notes: "", status: "open" }];
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Add open work"]')!.click(),
    );
    expect(mocks.prompt).toHaveBeenCalledWith(
      "Add open work",
      undefined,
      expect.any(Array),
      "plain-text",
      "",
    );
    mocks.rpc.mockResolvedValueOnce({ id: "new", title: "New task", notes: "", status: "open" });
    const buttons = mocks.prompt.mock.calls.at(-1)![2];
    await act(async () =>
      buttons.find((button: { text: string }) => button.text === "Save").onPress("New task"),
    );
    expect(mocks.rpc).toHaveBeenCalledWith("scratchpad/create", {
      botId: "bot-fixture",
      title: "New task",
      conversationMode: "shared",
    });
    const complete = container.querySelector<HTMLButtonElement>(
      '[aria-label="Complete New task"]',
    )!;
    expect(complete.getAttribute("role")).toBe("checkbox");
    expect(JSON.parse(complete.dataset.style!)).toMatchObject({ minHeight: 22, width: 22 });
    expect(complete.dataset.hitSlop).toBe("11");
    mocks.rpc.mockResolvedValueOnce({});
    await act(async () => complete.click());
    expect(mocks.rpc).toHaveBeenCalledWith("scratchpad/update", { itemId: "new", status: "done" });
    expect(container.textContent).not.toContain("New task");
  });

  it("restores instructions through the history icon's native menu", async () => {
    mocks.history = [
      {
        id: "v1",
        instructions: "Earlier",
        reason: "Manual edit",
        createdAt: "2026-10-01T00:00:00Z",
      },
    ];
    await render();
    const history = container.querySelector('[data-menu="Instruction history"]')!;
    expect(history.querySelector('[aria-label="Instruction history"]')).not.toBeNull();
    await act(async () => history.querySelector<HTMLButtonElement>("button")!.click());
    expect(mocks.alert).toHaveBeenCalledWith("Restore", "Earlier", expect.any(Array));
    mocks.rpc.mockResolvedValueOnce({ id: "bot-fixture", instructions: "Earlier" });
    await act(async () => mocks.alert.mock.calls.at(-1)![2][1].onPress());
    expect(mocks.rpc).toHaveBeenCalledWith("bots/restoreInstructions", {
      botId: "bot-fixture",
      versionId: "v1",
      expectedInstructions: "",
    });
  });

  it.each([false, true])(
    "locks instruction edits and Save during restore (fails: %s)",
    async (fails) => {
      mocks.history = [
        {
          id: "v1",
          instructions: "Earlier",
          reason: "Manual edit",
          createdAt: "2026-10-01T00:00:00Z",
        },
      ];
      const restore = deferred<{ id: string; instructions: string }>();
      mocks.rpc.mockReturnValue(restore.promise);
      mocks.autoSpeak = true;
      await render();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="Read replies aloud"]')!.click(),
      );
      const history = container.querySelector('[data-menu="Instruction history"]')!;
      await act(async () => history.querySelector<HTMLButtonElement>("button")!.click());
      const confirm = mocks.alert.mock.calls.at(-1)![2][1].onPress;
      await act(async () => {
        confirm();
        confirm();
      });
      const input = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Instructions"]',
      )!;
      expect(input.disabled).toBe(true);
      const save = headerButton("Save")!;
      expect(save.disabled).toBe(true);
      await act(async () => save.click());
      expect(mocks.rpc).toHaveBeenCalledTimes(1);
      await act(async () => {
        if (fails) restore.reject(new Error("restore failed"));
        else restore.resolve({ id: "bot-fixture", instructions: "Earlier" });
      });
      expect(input.disabled).toBe(false);
      expect(input.value).toBe(fails ? "" : "Earlier");
      if (fails) expect(container.textContent).toContain("restore failed");
      expect(mocks.back).not.toHaveBeenCalled();
    },
  );

  it("does not start a restore while Save is in flight", async () => {
    mocks.history = [
      {
        id: "v1",
        instructions: "Earlier",
        reason: "Manual edit",
        createdAt: "2026-10-01T00:00:00Z",
      },
    ];
    const save = deferred();
    mocks.rpc.mockReturnValue(save.promise);
    mocks.autoSpeak = true;
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Read replies aloud"]')!.click(),
    );
    const button = headerButton("Save")!;
    await act(async () => button.click());
    // The restore asks first in a modal alert, so it can only be started from the menu.
    const history = container.querySelector('[data-menu="Instruction history"]')!;
    await act(async () => history.querySelector<HTMLButtonElement>("button")!.click());
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).toHaveBeenCalledWith("bots/update", expect.any(Object));
    await act(async () => save.resolve());
  });

  it("exports through the share sheet and confirms conversation clearing", async () => {
    await render();
    mocks.rpc.mockResolvedValueOnce({ version: 1 });
    const button = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (node) => node.textContent === label,
      )!;
    await act(async () => button("Export").click());
    expect(mocks.rpc).toHaveBeenCalledWith("export/bot", { botId: "bot-fixture" });
    expect(mocks.share).toHaveBeenCalledWith({ message: JSON.stringify({ version: 1 }, null, 2) });
    mocks.rpc.mockClear();
    await act(async () => button("Clear conversation").click());
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.rpc.mockResolvedValueOnce({ ok: true });
    await act(async () => mocks.alert.mock.calls.at(-1)![2][1].onPress());
    expect(mocks.rpc).toHaveBeenCalledWith("threads/clear", { botId: "bot-fixture" });
  });

  it("opens avatar controls from the header and closes the sheet", async () => {
    await render();
    expect(container.textContent).not.toContain("Shape");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit avatar"]')!.click(),
    );
    expect(container.textContent).toContain("Shape");
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Done")!
        .click(),
    );
    expect(container.textContent).not.toContain("Shape");
  });

  it("keeps a legacy set until explicitly switched, saves the choice, and reloads it", async () => {
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit avatar"]')!.click(),
    );
    const setMenu = () => container.querySelector('[data-menu="Icon set"]')!;
    const option = (label: string) =>
      [...setMenu().querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === label,
      )!;
    expect(option("Original").dataset.state).toBe("on");
    expect(mocks.rpc).not.toHaveBeenCalled();
    await act(async () => option("Minimal").click());
    mocks.rpc.mockResolvedValueOnce({ avatarSet: "rakazo" });
    await act(async () => headerButton("Save")!.click());
    expect(mocks.rpc).toHaveBeenCalledWith("bots/update", {
      botId: "bot-fixture",
      avatarSet: "rakazo",
    });
    act(() => root.unmount());
    root = createRoot(container);
    mocks.avatarSet = "rakazo";
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit avatar"]')!.click(),
    );
    expect(option("Minimal").dataset.state).toBe("on");
    await act(async () => option("Original").click());
    mocks.rpc.mockResolvedValueOnce({ avatarSet: "organic" });
    await act(async () => headerButton("Save")!.click());
    expect(mocks.rpc).toHaveBeenLastCalledWith("bots/update", {
      botId: "bot-fixture",
      avatarSet: "organic",
    });
  });

  it("expands Advanced for a native model deep link", async () => {
    mocks.focus = "model";
    await act(async () => root.render(<BotSettingsScreen />));
    expect(container.querySelector('[aria-label="Advanced"]')?.getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(container.textContent).toContain("Model");
  });

  it("commits a native profile prompt immediately and leaves cancellation unchanged", async () => {
    mocks.rpc.mockResolvedValue(undefined);
    await act(async () => root.render(<BotSettingsScreen />));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')!.click(),
    );
    const buttons = mocks.prompt.mock.lastCall![2] as { onPress?: (value?: string) => void }[];
    await act(async () => buttons[1]!.onPress!("Atlas"));
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("bots/update", {
      botId: "bot-fixture",
      name: "Atlas",
    });
    expect(container.querySelector('[aria-label="Edit name"]')?.textContent).toBe("Atlas");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')!.click(),
    );
    const cancel = (mocks.prompt.mock.lastCall![2] as { onPress?: () => void }[])[0]!;
    await act(async () => cancel.onPress?.());
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[aria-label="Edit name"]')?.textContent).toBe("Atlas");
  });

  it("shows a quiet header with no Save or empty context groups", async () => {
    await act(async () => root.render(<BotSettingsScreen />));
    expect(container.textContent).not.toContain("Open work");
    expect(container.textContent).not.toContain("Memory");
    expect(headerButton("Save") !== undefined).toBe(false);
  });

  it("limits open work and memory lists until Show more", async () => {
    mocks.work = Array.from({ length: 7 }, (_, i) => ({
      id: `task-${i}`,
      title: `Task ${i}`,
      notes: "",
      status: "open",
    }));
    mocks.docs = Array.from({ length: 7 }, (_, i) => ({
      id: `doc-${i}`,
      path: `notes/${i}.md`,
      content: "Fixture notes",
    }));
    await act(async () => root.render(<BotSettingsScreen />));
    expect(container.textContent).not.toContain("notes/0.md");
    await expand();
    expect(container.textContent).not.toContain("Task 6");
    expect(container.textContent).not.toContain("notes/6.md");
    for (const button of [...container.querySelectorAll("button")].filter(
      (node) => node.textContent === "Show more",
    ))
      await act(async () => button.click());
    expect(container.textContent).toContain("Task 6");
    expect(container.textContent).toContain("notes/6.md");
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((node) => node.textContent === "notes/6.md")!
        .click(),
    );
    expect(mocks.push).toHaveBeenCalledWith({
      pathname: "/memory-note",
      params: { id: "doc-6", botId: "bot-fixture" },
    });
  });

  it("uses a dialog rather than inline fields on Android", async () => {
    mocks.os = "android";
    await act(async () => root.render(<BotSettingsScreen />));
    expect(container.querySelector('[aria-label="Name"]')).toBeNull();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')!.click(),
    );
    expect(container.querySelector('[aria-label="Name"]')).not.toBeNull();
    expect(mocks.prompt).not.toHaveBeenCalled();
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((node) => node.textContent === "Cancel")!
        .click(),
    );
    expect(container.querySelector('[aria-label="Name"]')).toBeNull();
  });

  it.each([
    ["whitespace-only edit", "Original", "Original "],
    ["untouched padded description", " Original ", null],
  ])("follows a new description with %s", async (_, original, edit) => {
    mocks.description = original;
    await render();
    const input = container.querySelector<HTMLTextAreaElement>(
      '[aria-label="How other bots see it"]',
    )!;
    if (edit !== null) {
      await act(async () => {
        input.value = edit;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    expect(headerButton("Save")).toBeFalsy();
    mocks.description = "Updated";
    await act(async () => queryClient.refetchQueries({ type: "active" }));
    expect(input.value).toBe("Updated");
    expect(headerButton("Save")).toBeFalsy();
  });

  it("sizes multiline editors from an unconstrained copy of their loaded content", async () => {
    mocks.instructions = "First line\nSecond line\nThird line\nFourth line\nFifth line";
    mocks.description = mocks.instructions;
    await render();
    for (const label of ["Instructions", "How other bots see it"]) {
      const input = container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
      const style = Object.assign({}, ...JSON.parse(input.dataset.style!).flat(Infinity));
      expect(style).toMatchObject({ position: "absolute", top: 0, bottom: 0, lineHeight: 22 });
      expect(input.dataset.scrollEnabled).toBe("false");
      expect(style.height).toBeUndefined();
      expect(style.maxHeight).toBeUndefined();
      const measure = input.previousElementSibling as HTMLElement;
      expect(measure.textContent).toBe(`${mocks.instructions}\u200b`);
      const measureStyle = Object.assign({}, ...JSON.parse(measure.dataset.style!).flat(Infinity));
      expect(measureStyle).toMatchObject({ minHeight: 98, lineHeight: 22, opacity: 0 });
      expect(measureStyle.height).toBeUndefined();
      expect(measureStyle.maxHeight).toBeUndefined();
      expect(style.padding).toBe(measureStyle.padding);
      await act(async () => {
        (input as HTMLTextAreaElement).value = "Short";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(measure.textContent).toBe("Short\u200b");
      await act(async () => {
        (input as HTMLTextAreaElement).value = "Line\n".repeat(20);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(measure.textContent).toBe(`${"Line\n".repeat(20)}\u200b`);
    }
  });

  it("hides advanced controls until expanded and follows the shared order", async () => {
    mocks.autoSpeak = true;
    mocks.dailyCheckIns = false;
    await act(async () => root.render(<BotSettingsScreen />));
    for (const label of [
      "Model",
      "Thinking",
      "Own computer",
      "Read replies aloud",
      "Device voice",
      "Manage other bots",
      "Instructions",
    ]) {
      expect(container.textContent).not.toContain(label);
    }
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Advanced"]')!;
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("role")).toBe("button");
    expect(JSON.parse(trigger.dataset.style!)).toMatchObject({ marginTop: 24, minHeight: 44 });
    const headings = [...container.querySelectorAll<HTMLElement>('[role="header"]')];
    expect(headings.map((heading) => heading.textContent)).toEqual(["Notifications"]);
    expect(trigger.querySelector('[data-ios="chevron.right"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Instructions"]')).toBeNull();
    await expand();
    expect(container.querySelector('[aria-label="Instructions"]')).not.toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.querySelector('[data-ios="chevron.down"]')).not.toBeNull();
    expect(JSON.parse((trigger.nextElementSibling as HTMLElement).dataset.style!)).toMatchObject({
      gap: 24,
      marginTop: 24,
    });
    const labels = {
      instructions: "Instructions",
      computer: "Own computer",
      model: "Model",
      readAloud: "Read replies aloud",
      voice: "Device voice",
      dailyCheckIns: "Daily check-ins on unfinished work",
      crossSpaceCommunication: "Allow cross-space bot communication",
      fleetManagement: "Manage other bots",
    };
    const actual = [...container.querySelectorAll("span")].flatMap((span) =>
      Object.entries(labels)
        .filter(
          ([key, label]) =>
            label === span.textContent &&
            (span.getAttribute("role") !== "header" || key === "model"),
        )
        .map(([key]) => key),
    );
    expect(actual).toEqual(
      Object.values(BOT_SETTINGS_SECTIONS)
        .flat()
        .filter((key) => key in labels && key !== "instructions"),
    );
    expect(actual).toEqual([
      "model",
      "computer",
      "readAloud",
      "voice",
      "dailyCheckIns",
      "crossSpaceCommunication",
      "fleetManagement",
    ]);

    await expand();
    expect(container.textContent).not.toContain("Read replies aloud");
  });

  it("propagates each saved notification choice from chat settings only after the save succeeds", async () => {
    vi.mocked(Notifications.getPresentedNotificationsAsync).mockResolvedValue([
      {
        request: {
          identifier: "direct-chat",
          content: {
            data: { botId: "bot-fixture", threadId: "thread-fixture", kind: "completion" },
          },
        },
      },
      {
        request: {
          identifier: "group-chat",
          content: { data: { botId: "bot-fixture", threadId: "group-thread", groupId: "group" } },
        },
      },
    ] as never);
    const first = deferred<{ threadId: string }>();
    mocks.rpc.mockReturnValueOnce(first.promise);
    await render();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="When it finishes or needs input"]',
    )!;
    await act(async () => toggle.click());
    expect(mocks.rpc).toHaveBeenCalledWith("bots/update", {
      botId: "bot-fixture",
      notifyOnFinish: false,
    });
    expect(afterChatNotifyChange).not.toHaveBeenCalled();
    expect(Notifications.dismissNotificationAsync).not.toHaveBeenCalled();
    await act(async () => first.resolve({ threadId: "thread-fixture" }));
    expect(Notifications.dismissNotificationAsync).toHaveBeenCalledExactlyOnceWith("direct-chat");
    expect(afterChatNotifyChange).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.test",
      "token",
      "space-a",
      { botId: "bot-fixture", threadId: "thread-fixture", notify: false },
    );

    mocks.rpc.mockResolvedValueOnce({ threadId: "thread-fixture" });
    await act(async () => toggle.click());
    expect(vi.mocked(afterChatNotifyChange).mock.calls).toEqual([
      [
        "https://api.example.test",
        "token",
        "space-a",
        { botId: "bot-fixture", threadId: "thread-fixture", notify: false },
      ],
      [
        "https://api.example.test",
        "token",
        "space-a",
        { botId: "bot-fixture", threadId: "thread-fixture", notify: true },
      ],
    ]);
    expect(Notifications.dismissNotificationAsync).toHaveBeenCalledTimes(1);
  });

  it("dismisses direct-chat notifications when muting before the bot loads", async () => {
    const loading = deferred();
    mocks.loadBot.mockReturnValueOnce(loading.promise);
    mocks.rpc.mockResolvedValueOnce({ threadId: "thread-fixture" });
    vi.mocked(Notifications.getPresentedNotificationsAsync).mockResolvedValue([
      {
        request: {
          identifier: "direct-chat",
          content: {
            data: {
              "rakazo.botId": "bot-fixture",
              "rakazo.threadId": "thread-fixture",
              kind: "completion",
            },
          },
        },
      },
      {
        request: {
          identifier: "group-chat",
          content: {
            data: {
              "rakazo.botId": "bot-fixture",
              "rakazo.threadId": "group-thread",
              "rakazo.groupId": "group-fixture",
            },
          },
        },
      },
    ] as never);
    await render();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="When it finishes or needs input"]',
    )!;
    await act(async () => toggle.click());
    expect(mocks.rpc).toHaveBeenCalledWith("bots/update", {
      botId: "bot-fixture",
      notifyOnFinish: false,
    });
    expect(Notifications.dismissNotificationAsync).toHaveBeenCalledExactlyOnceWith("direct-chat");
    expect(afterChatNotifyChange).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.test",
      "token",
      "space-a",
      { botId: "bot-fixture", threadId: "thread-fixture", notify: false },
    );
    await act(async () => loading.resolve());
    expect(Notifications.dismissNotificationAsync).toHaveBeenCalledTimes(1);
  });

  it("does not propagate a notification change when saving from chat settings fails", async () => {
    mocks.rpc.mockRejectedValueOnce(new Error("offline"));
    await render();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="When it finishes or needs input"]',
    )!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(afterChatNotifyChange).not.toHaveBeenCalled();
    expect(Notifications.dismissNotificationAsync).not.toHaveBeenCalled();
    expect(container.textContent).toContain("offline");
  });

  it("queues notifications and ignores an older failure before saving the latest choice", async () => {
    const first = deferred();
    mocks.rpc.mockReturnValueOnce(first.promise);
    await render();
    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="When it finishes or needs input"]',
    )!;
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    mocks.rpc.mockResolvedValueOnce({ threadId: "thread-fixture" });
    await act(async () => first.reject(new Error("older failure")));
    expect(mocks.rpc).toHaveBeenLastCalledWith("bots/update", {
      botId: "bot-fixture",
      notifyOnFinish: false,
    });
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).not.toContain("older failure");
    mocks.rpc.mockRejectedValueOnce(new Error("latest failure"));
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("latest failure");
  });

  it.each([
    { firstFails: false, latestFails: false },
    { firstFails: true, latestFails: false },
    { firstFails: false, latestFails: true },
    { firstFails: true, latestFails: true },
  ])(
    "serializes name edits (first fails: $firstFails, latest fails: $latestFails)",
    async ({ firstFails, latestFails }) => {
      const first = deferred();
      const last = deferred();
      mocks.rpc.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
      await render();
      const edit = async (value: string) => {
        await act(async () =>
          container.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')!.click(),
        );
        const buttons = mocks.prompt.mock.calls.at(-1)![2];
        await act(async () =>
          buttons.find((button: { text: string }) => button.text === "Save").onPress(value),
        );
      };
      await edit("First");
      await edit("Latest");
      expect(mocks.rpc.mock.calls).toEqual([
        ["bots/update", { botId: "bot-fixture", name: "First" }],
      ]);
      expect(container.textContent).toContain("Latest");
      await act(async () => {
        if (firstFails) first.reject(new Error("older failure"));
        else first.resolve();
      });
      expect(container.textContent).not.toContain("older failure");
      expect(mocks.rpc).toHaveBeenLastCalledWith("bots/update", {
        botId: "bot-fixture",
        name: "Latest",
      });
      expect(container.textContent).toContain("Latest");
      await act(async () => {
        if (latestFails) last.reject(new Error("latest failure"));
        else last.resolve();
      });
      const shown = container.querySelector('[aria-label="Edit name"]')!;
      expect(shown.textContent).toBe(latestFails ? (firstFails ? "Fixture" : "First") : "Latest");
      expect(headerButton("Save") !== undefined).toBe(false);
    },
  );

  it("saves read aloud and computer mode after expanding Advanced", async () => {
    mocks.rpc.mockResolvedValue(undefined);
    mocks.autoSpeak = true;
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Read replies aloud"]')!.click(),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Own computer"]')!.click(),
    );
    await act(async () => headerButton("Save")!.click());
    expect(mocks.rpc).toHaveBeenCalledWith("bots/setComputer", {
      botId: "bot-fixture",
      mode: "dedicated",
    });
    expect(mocks.rpc).toHaveBeenCalledWith(
      "bots/update",
      expect.objectContaining({ botId: "bot-fixture", autoSpeak: false }),
    );
  });

  it("persists bot management toggles immediately without adding them to unrelated saves", async () => {
    mocks.rpc.mockResolvedValue(undefined);
    await render();
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Manage other bots"]');
    if (!toggle) throw new Error("Missing bot management switch");
    await act(async () => {
      toggle.click();
    });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("bots/update", {
      botId: "bot-fixture",
      fleetManagement: true,
    });
    mocks.rpc.mockClear();
    const save = headerButton("Save");
    if (!save) {
      expect(container.querySelector('[aria-label="Save"]')).toBeNull();
      return;
    }
    await act(async () => {
      save.click();
    });
    for (const [, input] of mocks.rpc.mock.calls)
      expect(input).not.toHaveProperty("fleetManagement");
  });

  it("keeps the switch and Save enabled while saving and coalesces rapid toggles", async () => {
    const first = deferred();
    const last = deferred();
    mocks.rpc.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    await render();
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Manage other bots"]')!;
    const save = headerButton("Save")!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.disabled).toBe(false);
    expect(save).toBeUndefined();
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve());
    expect(mocks.rpc.mock.calls).toEqual([
      ["bots/update", { botId: "bot-fixture", fleetManagement: true }],
      ["bots/update", { botId: "bot-fixture", fleetManagement: false }],
    ]);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => last.reject(new Error("latest save failed")));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("latest save failed");
    expect(toggle.disabled).toBe(false);
  });

  it.each([false, true])(
    "holds Save until the switches have saved (failure: %s)",
    async (fails) => {
      const first = deferred();
      const last = deferred();
      let fleetCalls = 0;
      mocks.rpc.mockImplementation((_procedure: string, input: { fleetManagement?: boolean }) =>
        input.fleetManagement === undefined
          ? Promise.resolve(undefined)
          : ++fleetCalls === 1
            ? first.promise
            : last.promise,
      );
      mocks.autoSpeak = true;
      await render();
      const toggle = container.querySelector<HTMLButtonElement>(
        '[aria-label="Manage other bots"]',
      )!;
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="Read replies aloud"]')!.click(),
      );
      const save = () => headerButton("Save")!;
      await act(async () => toggle.click());
      expect(save().disabled).toBe(true);
      await act(async () => save().click());
      expect(toggle.disabled).toBe(false);
      await act(async () => toggle.click());
      await act(async () => first.resolve());
      expect(mocks.rpc).toHaveBeenCalledTimes(2);
      expect(save().disabled).toBe(true);
      await act(async () => {
        if (fails) last.reject(new Error("bot management write failed"));
        else last.resolve();
      });
      expect(save().disabled).toBe(false);
      expect(mocks.back).not.toHaveBeenCalled();
      if (fails) {
        expect(toggle.getAttribute("aria-checked")).toBe("true");
        expect(container.textContent).toContain("bot management write failed");
        expect(toggle.disabled).toBe(false);
      }
      await act(async () => save().click());
      expect(mocks.rpc).toHaveBeenLastCalledWith("bots/update", {
        botId: "bot-fixture",
        autoSpeak: false,
      });
      expect(mocks.back).toHaveBeenCalledOnce();
    },
  );

  it("keeps a failed bot management write visible without an unrelated Save", async () => {
    mocks.rpc.mockRejectedValueOnce(new Error("offline"));
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Manage other bots"]')!.click(),
    );
    expect(headerButton("Save") !== undefined).toBe(false);
    expect(mocks.back).not.toHaveBeenCalled();
    expect(container.textContent).toContain("offline");
  });

  it("does not resend saved edits when Save is retried after a failed write", async () => {
    mocks.rpc.mockImplementation(async (procedure: string) => {
      if (procedure === "bots/update") throw new Error("offline");
    });
    mocks.autoSpeak = true;
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Own computer"]')!.click(),
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Read replies aloud"]')!.click(),
    );
    const save = () => headerButton("Save")!;
    await act(async () => save().click());
    expect(mocks.rpc.mock.calls).toEqual([
      ["bots/setComputer", { botId: "bot-fixture", mode: "dedicated" }],
      ["bots/update", { botId: "bot-fixture", autoSpeak: false }],
    ]);
    expect(mocks.back).not.toHaveBeenCalled();
    expect(container.textContent).toContain("offline");
    mocks.rpc.mockClear();
    mocks.rpc.mockResolvedValue(undefined);
    await act(async () => save().click());
    expect(mocks.rpc.mock.calls).toEqual([
      ["bots/update", { botId: "bot-fixture", autoSpeak: false }],
    ]);
    expect(mocks.back).toHaveBeenCalledOnce();
  });

  it("coalesces a queued value matching the confirmed save", async () => {
    const first = deferred();
    mocks.rpc.mockReturnValueOnce(first.promise);
    await render();
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Manage other bots"]')!;
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    await act(async () => first.resolve());
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("restores the bot management toggle when saving fails", async () => {
    mocks.rpc.mockRejectedValueOnce(new Error("offline"));
    await render();
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Manage other bots"]');
    if (!toggle) throw new Error("Missing bot management switch");
    await act(async () => {
      toggle.click();
    });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith("bots/update", {
      botId: "bot-fixture",
      fleetManagement: true,
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(false);
    expect(container.textContent).toContain("offline");
  });

  it("marks the current voice, keeps the plain row, and saves before playing a sample", async () => {
    mocks.autoSpeak = true;
    await render();
    const actions = menu()!.querySelectorAll("button");
    expect([...actions].map((action) => [action.textContent, action.dataset.state])).toEqual([
      ["Alice (en-US)", "on"],
      ["Beth (en-GB)", "off"],
    ]);
    const labels = [...container.querySelectorAll("span")];
    const label = (text: string) => labels.find((item) => item.textContent === text)!;
    const style = (node: HTMLElement) =>
      Object.assign({}, ...[JSON.parse(node.dataset.style!)].flat(Infinity));
    expect(style(label("Device voice"))).toEqual(style(label("Read replies aloud")));
    const row = menu()!.firstElementChild as HTMLElement;
    expect(row.contains(label("Device voice"))).toBe(true);
    const trigger = row.firstElementChild!;
    expect(trigger.getAttribute("role")).toBe("button");
    expect(trigger.getAttribute("aria-label")).toBe("Device voice");
    expect(trigger.getAttribute("aria-valuetext")).toBe("Alice (en-US)");
    expect(trigger.contains(label("Alice (en-US)"))).toBe(true);
    expect(menu()!.querySelector("i")!.dataset).toMatchObject({
      ios: "chevron.up.chevron.down",
      android: "chevron-expand",
    });
    await act(async () =>
      mocks.layouts.get(menu()!.parentElement!)!({ nativeEvent: { layout: { width: 320 } } }),
    );
    expect(JSON.parse(row.dataset.style!).at(-1)).toEqual({ width: 320 });
    await act(async () => actions[1]!.click());
    expect(mocks.setVoiceForBot).toHaveBeenCalledWith("bot-fixture", "voice-b");
    expect(mocks.stopVoicePlayback).toHaveBeenCalledOnce();
    expect(mocks.speak).toHaveBeenCalledWith("Hi, I'm Fixture.", { voice: "voice-b", rate: 1 });
    expect(mocks.setVoiceForBot.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.speak.mock.invocationCallOrder[0]!,
    );
    expect([...menu()!.querySelectorAll("button")].map((action) => action.dataset.state)).toEqual([
      "off",
      "on",
    ]);
  });

  it("restores the checkmark and skips the sample when saving fails", async () => {
    mocks.setVoiceForBot.mockRejectedValueOnce(new Error("Save failed"));
    await render();
    await act(async () => menu()!.querySelectorAll("button")[1]!.click());
    expect(menu()!.querySelector("button")!.dataset.state).toBe("on");
    expect(container.textContent).toContain("Could not save that voice");
    expect(mocks.speak).not.toHaveBeenCalled();
  });

  it.each([
    { firstSucceeds: false, latestSucceeds: true },
    { firstSucceeds: false, latestSucceeds: false },
    { firstSucceeds: true, latestSucceeds: false },
    { firstSucceeds: true, latestSucceeds: true },
  ])(
    "keeps overlapping choices consistent (first saves: $firstSucceeds, latest saves: $latestSucceeds)",
    async ({ firstSucceeds, latestSucceeds }) => {
      mocks.deviceVoices.mockResolvedValue([
        ...offered,
        { identifier: "voice-c", name: "Clara", language: "en-US" },
      ]);
      const first = deferred();
      const latest = deferred();
      mocks.setVoiceForBot.mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise);
      await render();
      const actions = () => [...menu()!.querySelectorAll("button")];
      await act(async () => actions()[1]!.click());
      await act(async () => actions()[2]!.click());
      expect(mocks.setVoiceForBot.mock.calls).toEqual([
        ["bot-fixture", "voice-b"],
        ["bot-fixture", "voice-c"],
      ]);

      await act(async () => {
        if (firstSucceeds) first.resolve();
        else first.reject(new Error("First save failed"));
      });
      expect(actions().map((action) => action.dataset.state)).toEqual(["off", "off", "on"]);
      expect(container.textContent).not.toContain("Could not save that voice");
      expect(mocks.speak).not.toHaveBeenCalled();

      await act(async () => {
        if (latestSucceeds) latest.resolve();
        else latest.reject(new Error("Latest save failed"));
      });
      const savedIndex = latestSucceeds ? 2 : firstSucceeds ? 1 : 0;
      expect(actions().map((action) => action.dataset.state)).toEqual(
        [0, 1, 2].map((index) => (index === savedIndex ? "on" : "off")),
      );
      if (latestSucceeds) {
        expect(container.textContent).not.toContain("Could not save that voice");
        expect(mocks.speak).toHaveBeenCalledExactlyOnceWith("Hi, I'm Fixture.", {
          voice: "voice-c",
          rate: 1,
        });
      } else {
        expect(container.textContent).toContain("Could not save that voice");
        expect(mocks.speak).not.toHaveBeenCalled();
      }
    },
  );

  it.each([{ voices: [] }, { voices: offered.slice(0, 1) }])(
    "shows a plain row without a menu for $voices.length voices",
    async ({ voices }) => {
      mocks.deviceVoices.mockResolvedValue(voices);
      await render();
      expect(menu()).toBeNull();
      const row = container.querySelector<HTMLElement>('[aria-label="Device voice"]')!;
      expect(row.tagName).toBe("DIV");
      expect(row.getAttribute("role")).toBeNull();
      expect(row.lastElementChild!.tagName).toBe("SPAN");
      expect(row.lastElementChild!.textContent).toBe(row.getAttribute("aria-valuetext"));
      expect(row.querySelector('i[data-ios="chevron.up.chevron.down"]')).toBeNull();
    },
  );

  it("offers the only voice when the bot has none assigned", async () => {
    mocks.deviceVoices.mockResolvedValue(offered.slice(0, 1));
    mocks.voiceForBot.mockResolvedValue(undefined);
    await render();
    await act(async () => menu()!.querySelector("button")!.click());
    expect(mocks.setVoiceForBot).toHaveBeenCalledWith("bot-fixture", "voice-a");
  });

  it("keeps a destructive retry row after failure and replaces it with a menu on success", async () => {
    mocks.deviceVoices.mockRejectedValueOnce(new Error("Load failed"));
    await render();
    expect(menu()).toBeNull();
    expect(
      container
        .querySelector('[aria-label="Device voice"]')!
        .querySelector('i[data-ios="chevron.up.chevron.down"]'),
    ).toBeNull();
    const retry = () =>
      [...container.querySelectorAll("button")].find((item) =>
        item.textContent?.includes("Could not load voices"),
      )!;
    expect(retry().querySelectorAll("span")[1]!.dataset.style).toContain('"color":"error"');
    mocks.deviceVoices.mockRejectedValueOnce(new Error("Still unavailable"));
    await act(async () => retry().click());
    expect(menu()).toBeNull();
    await act(async () => retry().click());
    expect(menu()).not.toBeNull();
    expect(container.textContent).not.toContain("Could not load voices");
    expect(mocks.speak).not.toHaveBeenCalled();
  });

  it("preserves Model/Thinking menus and their empty default choice", async () => {
    const onChange = vi.fn();
    const props: ComponentProps<typeof MenuPicker> = {
      label: "Model",
      choices: [
        { key: "", label: "Default" },
        { key: "model-a", label: "Model A" },
      ],
      value: "model-a",
      onChange,
    };
    await act(async () => root.render(<MenuPicker {...props} />));
    const actions = container.querySelectorAll("button");
    expect(actions[1]!.dataset.state).toBe("on");
    await act(async () => actions[0]!.click());
    expect(onChange).toHaveBeenCalledWith("");
    expect(container.querySelector("i")!.dataset.ios).toBe("chevron.up.chevron.down");
  });

  it("shows a placeholder until a choice is explicitly selected", async () => {
    const onChange = vi.fn();
    await act(async () =>
      root.render(
        <MenuPicker
          label="Section"
          placeholder="Choose a section"
          choices={[
            { key: "first", label: "Timeline (1)" },
            { key: "second", label: "Timeline (2)" },
          ]}
          value=""
          onChange={onChange}
        />,
      ),
    );
    expect(container.querySelector('[aria-label="Section"]')?.getAttribute("aria-valuetext")).toBe(
      "Choose a section",
    );
    const actions = [...container.querySelectorAll("button")];
    expect(actions.map((action) => action.dataset.state)).toEqual(["off", "off"]);
    await act(async () => actions[1]!.click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith("second");
  });

  it.each([false, true])(
    "sizes the menu trigger to its measured width (plain=%s)",
    async (plain) => {
      await act(async () =>
        root.render(
          <MenuPicker
            choices={[{ key: "", label: "Space default" }]}
            divider
            label="Model"
            onChange={vi.fn()}
            plain={plain}
            value=""
          />,
        ),
      );
      const nativeMenu = container.querySelector<HTMLElement>('[data-menu="Model"]')!;
      const trigger = nativeMenu.firstElementChild as HTMLElement;
      const triggerStyle = () => Object.assign({}, ...JSON.parse(trigger.dataset.style!).flat());
      expect(triggerStyle()).toMatchObject({ alignSelf: "stretch" });
      expect(triggerStyle().width).toBeUndefined();
      expect(JSON.parse(nativeMenu.dataset.style!)).toEqual({ alignSelf: "stretch" });
      for (const width of [320, 480]) {
        await act(async () =>
          mocks.layouts.get(nativeMenu.parentElement!)!({ nativeEvent: { layout: { width } } }),
        );
        expect(triggerStyle().width).toBe(width);
      }
    },
  );
});

it("opens a native name prompt from the centred header", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<BotSettingsScreen />));
  expect(host.querySelector('[placeholder="Name this bot"]')).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Edit name"]')!.click());
  expect(mocks.prompt).toHaveBeenCalledWith(
    "Name",
    undefined,
    expect.any(Array),
    "plain-text",
    "Fixture",
  );
  await act(async () => root.unmount());
});

it.each(["  \n", "# Fixture\n\n"])("hides empty memory: %j", async (content) => {
  mocks.docs = [{ id: "empty", path: "MEMORY.md", content }];
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<BotSettingsScreen />));
    expect(host.textContent).not.toContain("MEMORY.md");
  } finally {
    await act(async () => root.unmount());
  }
});
