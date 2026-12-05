// @vitest-environment jsdom

import type { ComputerStatus } from "@rakazo/contracts";
import { COMPUTER_ALLOWANCE_USED_ERROR } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { computerLabel } from "@rakazo/i18n/computer-usage";
import type { ReactNode, Ref } from "react";
import { act, createElement, Fragment, useEffect, useImperativeHandle } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Computer from "../../app/computer";

const rpc = vi.hoisted(() => vi.fn());
const nativeAlerts = vi.hoisted(() => ({
  shown: [] as Array<{
    title: string;
    buttons: Array<{ text: string; style?: string; onPress?: () => void }>;
    options?: { cancelable?: boolean };
  }>,
}));
const fullWindow = vi.hoisted(() => ({
  requestClose: undefined as (() => void) | undefined,
}));
const phoneKeyboard = vi.hoisted(() => ({ closeKeyboard: vi.fn(() => false) }));
const awake = vi.hoisted(() => ({ tags: new Set<string>() }));
const webView = vi.hoisted(() => ({ props: {} as Record<string, unknown> }));
const textScale = vi.hoisted(() => ({ fontScale: 1 }));
const appState = vi.hoisted(() => ({ listeners: new Set<(state: string) => void>() }));
const foreground = vi.hoisted(() => ({ value: true }));
const folds = vi.hoisted(() => ({
  regions: [] as Array<{ x: number; y: number; width: number; height: number }>,
}));
const screens = vi.hoisted(() => ({
  mounts: 0,
  // Every page a WebView started loading, in order.
  loads: [] as string[],
  error: undefined as undefined | (() => void),
  onMessage: undefined as
    | ((event: { nativeEvent: { data: string; url?: string } }) => void)
    | undefined,
  source: "",
  onLoadStart: undefined as ((event?: { nativeEvent: { url: string } }) => void) | undefined,
}));
const picker = vi.hoisted(() => ({
  mounts: 0,
  props: undefined as
    | { value?: string; disabled?: boolean; onChange: (mode: string) => void }
    | undefined,
}));

vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("react-native", () => {
  function MockView(props: {
    children?: ReactNode;
    style?: {
      flexDirection?: string;
      flex?: number;
      alignSelf?: string;
      color?: string;
      height?: number;
      paddingTop?: number;
    };
    keyboardShouldPersistTaps?: string;
  }) {
    return createElement(
      "div",
      {
        "data-color": props.style?.color,
        "data-direction": props.style?.flexDirection,
        "data-flex": props.style?.flex,
        "data-align-self": props.style?.alignSelf,
        "data-height": props.style?.height,
        "data-padding-top": props.style?.paddingTop,
        "data-persist-taps": props.keyboardShouldPersistTaps,
      },
      props.children,
    );
  }

  function MockPressable(props: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { busy?: boolean };
    disabled?: boolean;
  }) {
    return createElement(
      "button",
      {
        type: "button",
        role: props.accessibilityRole,
        "aria-label": props.accessibilityLabel,
        "aria-busy": props.accessibilityState?.busy,
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
      },
      props.children,
    );
  }

  function MockModal(props: {
    children?: ReactNode;
    visible?: boolean;
    onRequestClose?: () => void;
  }) {
    fullWindow.requestClose = props.onRequestClose;
    return props.visible ? createElement("section", null, props.children) : null;
  }

  return {
    ActivityIndicator: (props: { size?: string }) =>
      createElement("progress", { "data-size": props.size }),
    Alert: {
      alert: (
        title: string,
        _message: string | undefined,
        buttons: Array<{ text: string; style?: string; onPress?: () => void }>,
        options?: { cancelable?: boolean },
      ) => {
        nativeAlerts.shown.push({ title, buttons, options });
      },
    },
    AppState: {
      addEventListener: (_type: string, listener: (state: string) => void) => {
        appState.listeners.add(listener);
        return { remove: () => appState.listeners.delete(listener) };
      },
    },
    Modal: MockModal,
    StyleSheet: { create: <T,>(styles: T) => styles },
    Pressable: MockPressable,
    ScrollView: MockView,
    Text: MockView,
    View: MockView,
    useWindowDimensions: () => ({ width: 393, height: 852, scale: 3, ...textScale }),
  };
});

vi.mock("../platform/app-foreground", () => ({
  useAppForeground: () => foreground.value,
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children, enabled }: { children: ReactNode; enabled?: boolean }) =>
    createElement("div", { "data-avoids-keyboard": String(enabled ?? true) }, children),
}));
vi.mock("../../components/computers/computer-keyboard-bar", () => ({
  ComputerKeyboardBar: (props: { active: boolean; ref?: Ref<{ closeKeyboard(): boolean }> }) => {
    useImperativeHandle(props.ref, () => ({ closeKeyboard: phoneKeyboard.closeKeyboard }));
    return createElement("div", { "data-keyboard-bar": true, "data-active": String(props.active) });
  },
}));
vi.mock("expo-keep-awake", () => ({
  useKeepAwake: (tag: string) => {
    useEffect(() => {
      awake.tags.add(tag);
      return () => {
        awake.tags.delete(tag);
      };
    }, [tag]);
  },
}));

vi.mock("react-native-webview", () => {
  return {
    WebView: (props: {
      accessibilityElementsHidden?: boolean;
      importantForAccessibility?: string;
      onMessage?: (event: { nativeEvent: { data: string; url?: string } }) => void;
      onError?: () => void;
      source?: { uri: string };
      onLoadStart?: (event?: { nativeEvent: { url: string } }) => void;
    }) => {
      webView.props = props;
      screens.onMessage = props.onMessage;
      screens.error = props.onError;
      screens.source = props.source?.uri ?? "";
      screens.onLoadStart = props.onLoadStart;
      useEffect(() => {
        screens.mounts += 1;
      }, []);
      const uri = props.source?.uri ?? "";
      useEffect(() => {
        screens.loads.push(uri);
      }, [uri]);
      return createElement("iframe", {
        title: "screen",
        "data-elements-hidden": String(Boolean(props.accessibilityElementsHidden)),
        "data-important": props.importantForAccessibility ?? "auto",
      });
    },
  };
});

vi.mock("react-native-safe-area-context", () => {
  const Passthrough = (props: { children?: ReactNode }) =>
    createElement(Fragment, null, props.children);
  return {
    initialWindowMetrics: null,
    SafeAreaProvider: Passthrough,
    SafeAreaView: Passthrough,
  };
});

const routeParams = vi.hoisted(() => ({ botId: "bot-1" as string | undefined }));
const routerPush = vi.hoisted(() => vi.fn());
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ botId: routeParams.botId, name: "Basil" }),
  useNavigation: () => ({ setOptions: () => undefined }),
  useRouter: () => ({ push: routerPush }),
}));

vi.mock("../layout/fold-regions", () => ({ useFoldRegions: () => folds.regions }));

vi.mock("../../components/native/native-action-button", () => {
  return {
    NativeActionButton: (props: {
      label: string;
      onPress: () => void;
      prominence?: string;
      size?: string;
      disabled?: boolean;
    }) =>
      createElement(
        "button",
        {
          type: "button",
          "data-prominence": props.prominence,
          "data-size": props.size,
          disabled: props.disabled,
          onClick: props.onPress,
        },
        props.label,
      ),
  };
});

vi.mock("../../components/native/glass-icon-button", () => {
  return {
    GlassIconButton: (props: { accessibilityLabel: string; onPress: () => void }) =>
      createElement("button", {
        type: "button",
        "aria-label": props.accessibilityLabel,
        onClick: props.onPress,
      }),
  };
});

vi.mock("../../components/computers/computer-mode-picker", () => {
  return {
    ComputerModePicker: (props: {
      value?: string;
      disabled?: boolean;
      onChange: (mode: string) => void;
    }) => {
      picker.props = props;
      useEffect(() => {
        picker.mounts += 1;
      }, []);
      return null;
    },
  };
});

const apiBase = vi.hoisted(() => ({ current: "https://api.example.test" }));
vi.mock("../api/api", () => ({ currentApiBase: () => apiBase.current, rpc }));

vi.mock("../native/native", () => ({
  useMobileTokens: () => ({
    background: "background",
    border: "border",
    card: "card",
    foreground: "foreground",
    muted: "muted",
    mutedForeground: "muted-foreground",
    primary: "primary",
    destructive: "destructive",
    success: "success",
  }),
}));

vi.mock("../native/native-controls", () => ({ iosAtLeast: () => false }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));

const botWorking: ComputerStatus = {
  botId: "bot-1",
  mode: "team",
  kind: "docker",
  state: "running",
  controlHolder: "none",
  controlBotId: null,
  takeoverRequested: false,
  screenAvailable: true,
  screenWidth: 1280,
  screenHeight: 800,
  homeRevision: null,
  busyBotName: "Basil",
  canUpdate: false,
  terminalAvailable: false,
};

function respond(status: ComputerStatus, screenUrl = "https://screen.example.test/embed") {
  rpc.mockImplementation(async (method: string) => {
    if (method === "computer/status") return status;
    if (method === "computer/screenUrl") return { url: screenUrl };
    return {};
  });
}

function calls(method: string) {
  return rpc.mock.calls.filter(([called]) => called === method);
}

describe("computer screen", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    rpc.mockReset();
    routeParams.botId = "bot-1";
    textScale.fontScale = 1;
    picker.mounts = 0;
    picker.props = undefined;
    appState.listeners.clear();
    foreground.value = true;
    folds.regions = [];
    screens.mounts = 0;
    screens.loads = [];
    nativeAlerts.shown = [];
    fullWindow.requestClose = undefined;
    phoneKeyboard.closeKeyboard.mockReset();
    phoneKeyboard.closeKeyboard.mockReturnValue(false);
    awake.tags.clear();
    webView.props = {};
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container?.remove();
    root = undefined;
    container = undefined;
    vi.unstubAllGlobals();
  });

  async function settle() {
    await act(async () => {
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    });
  }

  async function render() {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root?.render(<Computer />);
    });
    await settle();
    return container;
  }

  function preview(view: HTMLElement) {
    const element = view.querySelector<HTMLButtonElement>('[aria-label="Open computer"]');
    if (!element) throw new Error("missing preview");
    return element;
  }

  function takeControlButtons(view: HTMLElement) {
    return Array.from(view.querySelectorAll("button")).filter(
      (button) => button.textContent === "Take control",
    );
  }

  it("offers Retry screen when the full-window page fails to load", async () => {
    respond(botWorking);
    const view = await render();
    await act(async () => preview(view).click());
    await settle();
    expect(view.querySelector("section iframe")).not.toBeNull();
    expect(screens.error).toBeTypeOf("function");
    act(() => screens.error?.());
    const window = view.querySelector("section");
    expect(window?.textContent).toContain("Could not load the desktop.");
    expect(window?.textContent).toContain("Retry screen");
  });

  it("keeps an unreachable screen's error while later reads rotate its token", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    respond(botWorking);
    const original = rpc.getMockImplementation()!;
    const expiresAt = Date.now() + 60 * 60_000;
    let token = 0;
    rpc.mockImplementation(async (method: string, ...args: unknown[]) => {
      if (method !== "computer/screenUrl") return original(method, ...args);
      token += 1;
      return { url: `http://127.0.0.1:5180/novnc/session/view/${expiresAt}.t${token}/embed.html` };
    });
    const view = await render();
    act(() => screens.error?.());
    expect(view.textContent).toContain("Could not load the desktop.");
    const mounted = screens.mounts;
    const reads = calls("computer/screenUrl").length;
    for (let poll = 0; poll < 5; poll += 1) {
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      await settle();
    }
    // The failed URL is read again once, and that fresh token alone does not reload the page.
    expect(calls("computer/screenUrl").length).toBe(reads + 1);
    expect(screens.mounts).toBe(mounted);
    expect(view.textContent).toContain("Could not load the desktop.");
    expect(view.textContent).toContain("Retry screen");
    vi.useRealTimers();
  });

  it("shows a fixed screen failure when the page stalls", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    respond(botWorking);
    const original = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (method: string, ...args: unknown[]) =>
      method === "computer/screenUrl"
        ? { url: "https://screen.example.test/novnc/session/view/1.first/vnc.html" }
        : original(method, ...args),
    );
    const view = await render();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(view.textContent).toContain("Could not connect to the computer screen");
    expect(view.textContent).toContain("Retry screen");
    vi.useRealTimers();
  });

  it("keeps an Android sandboxed screen connected past the state-report deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const screen = "https://screen.example.test/novnc/session/view/1.t/vnc.html";
    respond(botWorking, screen);
    const view = await render();
    await act(async () => {
      screens.onLoadStart?.({ nativeEvent: { url: screen } });
      screens.onMessage?.({
        nativeEvent: { url: "null", data: '{"rakazoScreen":"connected"}' },
      });
    });
    await act(async () => vi.advanceTimersByTimeAsync(16_000));
    expect(view.querySelector("iframe")).not.toBeNull();
    expect(view.textContent).not.toContain("Could not connect to the computer screen");
    expect(view.textContent).not.toContain("Retry screen");
    vi.useRealTimers();
  });

  it("rejects opaque state reports after navigating away from the authorized screen", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    respond(botWorking, "https://screen.example.test/novnc/session/view/1.t/vnc.html");
    const view = await render();
    await act(async () => {
      screens.onLoadStart?.({ nativeEvent: { url: "https://elsewhere.example.test/" } });
      screens.onMessage?.({
        nativeEvent: { url: "null", data: '{"rakazoScreen":"connected"}' },
      });
    });
    await act(async () => vi.advanceTimersByTimeAsync(16_000));
    expect(view.textContent).toContain("Could not connect to the computer screen");
    vi.useRealTimers();
  });

  it("does not rearm a connected retained page on token rotation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    respond(botWorking);
    const original = rpc.getMockImplementation()!;
    let token = "first";
    rpc.mockImplementation(async (method: string, ...args: unknown[]) =>
      method === "computer/screenUrl"
        ? { url: "https://screen.example.test/novnc/session/view/1." + token + "/vnc.html" }
        : original(method, ...args),
    );
    const view = await render();
    act(() =>
      screens.onMessage?.({
        nativeEvent: { data: JSON.stringify({ rakazoScreen: "connected" }), url: screens.source },
      }),
    );
    token = "second";
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    await settle();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(view.textContent).not.toContain("Could not connect to the computer screen");
    expect(view.textContent).not.toContain("Retry screen");
    vi.useRealTimers();
  });

  it("does not offer screen retry for a release error", async () => {
    respond({ ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null });
    const original = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (method: string, ...args: unknown[]) => {
      if (method === "computer/release") throw new Error("unavailable");
      return original(method, ...args);
    });
    const view = await render();
    const release = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Hand back control",
    );
    expect(release).toBeDefined();
    await act(async () => release?.click());
    await settle();
    expect(view.textContent).toContain("Could not continue");
    expect(view.textContent).not.toContain("Retry screen");
  });

  it("shows a fixed reason for a failed report and retries a healthy screen", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    respond(botWorking);
    const view = await render();
    const report = (data: Record<string, string>) =>
      act(() =>
        screens.onMessage?.({ nativeEvent: { data: JSON.stringify(data), url: screens.source } }),
      );
    expect(view.textContent).not.toContain("Could not connect to the computer screen");
    expect(screens.onMessage).toBeTypeOf("function");
    report({ rakazoScreen: "failed" });
    expect(view.textContent).toContain("Could not connect to the computer screen");
    const mounted = screens.mounts;
    const retry = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Retry screen",
    );
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    await settle();
    expect(screens.mounts).toBeGreaterThan(mounted);
    report({ rakazoScreen: "connected" });
    expect(view.textContent).not.toContain("Could not connect to the computer screen");
    // A drop reconnects by itself. A dying page's further terminal reports are more words for
    // the same drop: they don't spend tries. Only loads that come back without connecting do.
    const load = () => act(() => screens.onLoadStart?.());
    report({ rakazoScreen: "disconnected" });
    expect(view.textContent).not.toContain("The screen connection closed.");
    report({ rakazoScreen: "failed" });
    expect(view.textContent).not.toContain("Could not connect to the computer screen");
    report({ rakazoScreen: "failed" });
    expect(view.textContent).not.toContain("Could not connect to the computer screen");
    for (let reload = 0; reload < 3; reload += 1) {
      await load();
      report({ rakazoScreen: "failed" });
      if (reload < 2) {
        expect(view.textContent).not.toContain("Could not connect to the computer screen");
      }
    }
    expect(view.textContent).toContain("Could not connect to the computer screen");
    // A pressed Retry starts the screen over: its next flash connection still reconnects
    // with the whole budget rather than showing the error at once.
    const retryAgain = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Retry screen",
    );
    expect(retryAgain).toBeDefined();
    await act(async () => retryAgain?.click());
    await settle();
    await load();
    report({ rakazoScreen: "connected" });
    report({ rakazoScreen: "disconnected" });
    expect(view.textContent).not.toContain("The screen connection closed.");
    vi.useRealTimers();
  });

  it("gives a switched-to bot a fresh reconnect budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const bot2Working = { ...botWorking, botId: "bot-2" };
    rpc.mockImplementation(async (method: string, args?: { botId?: string }) => {
      const status = args?.botId === "bot-2" ? bot2Working : botWorking;
      if (method === "computer/status") return status;
      if (method === "computer/screenUrl") return { url: "https://screen.example.test/embed" };
      return {};
    });
    const view = await render();
    const report = (data: Record<string, string>) =>
      act(() =>
        screens.onMessage?.({ nativeEvent: { data: JSON.stringify(data), url: screens.source } }),
      );
    const load = () => act(() => screens.onLoadStart?.());
    // Exhaust this bot's screen: flash connections and failed reloads reach the error.
    await load();
    await report({ rakazoScreen: "connected" });
    await report({ rakazoScreen: "disconnected" });
    for (let reload = 0; reload < 3; reload += 1) {
      await load();
      await report({ rakazoScreen: "failed" });
    }
    expect(view.textContent).toContain("Could not connect to the computer screen");
    // Another bot's screen starts with its own budget: its first flash connection
    // reconnects instead of inheriting the exhausted one.
    routeParams.botId = "bot-2";
    await act(async () => {
      root?.render(<Computer />);
    });
    await settle();
    await load();
    await report({ rakazoScreen: "connected" });
    await report({ rakazoScreen: "disconnected" });
    expect(view.textContent).not.toContain("The screen connection closed.");
    vi.useRealTimers();
  });

  it("opens the full window from the preview without taking control from the bot", async () => {
    respond(botWorking);
    const view = await render();
    expect(view.querySelector("section")).toBeNull();

    await act(async () => preview(view).click());
    await settle();

    const fullWindow = view.querySelector("section");
    expect(fullWindow?.querySelector('[aria-label="Close computer"]')).not.toBeNull();
    expect(calls("computer/takeover")).toEqual([]);
    expect(view.querySelector("[data-keyboard-bar]")).toBeNull();
    const screens = view.querySelectorAll("iframe");
    expect(screens).toHaveLength(1);
    expect(fullWindow?.contains(screens[0] ?? null)).toBe(true);
    expect(screens[0]?.getAttribute("data-elements-hidden")).toBe("true");
    expect(screens[0]?.getAttribute("data-important")).toBe("no-hide-descendants");
    const buttons = takeControlButtons(view);
    expect(buttons).toHaveLength(2);
    for (const button of buttons) expect(button.dataset.prominence).toBe("secondary");

    const headerTakeControl = buttons.find((button) => fullWindow?.contains(button));
    expect(headerTakeControl).toBeDefined();
    respond({ ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null });
    await act(async () => headerTakeControl?.click());
    await settle();

    expect(calls("computer/takeover")).toEqual([["computer/takeover", { botId: "bot-1" }]]);
    expect(fullWindow?.querySelector("iframe")?.getAttribute("data-elements-hidden")).toBe("false");
    expect(fullWindow?.querySelector("iframe")?.getAttribute("data-important")).toBe("auto");
    expect(fullWindow?.querySelector("[data-keyboard-bar]")).not.toBeNull();
  });

  it("wakes a sleeping computer from the preview without taking control", async () => {
    respond({ ...botWorking, state: "suspended", busyBotName: null });
    const view = await render();
    expect(calls("computer/boot")).toEqual([]);

    await act(async () => preview(view).click());
    await settle();

    expect(calls("computer/boot")).toHaveLength(1);
    expect(calls("computer/takeover")).toEqual([]);
    expect(view.querySelector("[data-keyboard-bar]")).toBeNull();
  });

  it("takes control only from the Take control button", async () => {
    respond(botWorking);
    const view = await render();

    await act(async () => takeControlButtons(view)[0]?.click());
    await settle();

    expect(calls("computer/takeover")).toEqual([["computer/takeover", { botId: "bot-1" }]]);
  });

  function statusLabel(view: HTMLElement) {
    const label = Array.from(view.querySelectorAll("div")).find(
      (element) => element.textContent === "Basil is using it" && !element.querySelector("div"),
    );
    if (!label) throw new Error("missing status label");
    return label;
  }

  it("keeps the status beside Take control at standard text sizes", async () => {
    respond(botWorking);
    const view = await render();

    expect(statusLabel(view).parentElement?.dataset.direction).toBe("row");
    expect(statusLabel(view).dataset.flex).toBe("1");
    expect(statusLabel(view).dataset.alignSelf).toBeUndefined();
  });

  it("puts Take control under the status once text reaches its largest size", async () => {
    // Text stops growing at xxxLarge but the native button doesn't: at AX5 it took the row and
    // the label wrapped one letter per line.
    textScale.fontScale = 1.353;
    respond(botWorking);
    const view = await render();

    const row = statusLabel(view).parentElement;
    expect(row?.dataset.direction).toBe("column");
    expect(statusLabel(view).dataset.flex).toBeUndefined();
    expect(statusLabel(view).dataset.alignSelf).toBe("stretch");
    expect(row?.lastElementChild?.textContent).toBe("Take control");
  });

  it("remounts the mode picker when the status row restacks, without side effects", async () => {
    respond(botWorking);
    const pendingSwitch = new Promise(() => undefined);
    const status = rpc.getMockImplementation()!;
    rpc.mockImplementation((method: string, ...rest: unknown[]) =>
      method === "bots/setComputer" ? pendingSwitch : status(method, ...rest),
    );
    const view = await render();
    expect(picker.mounts).toBe(1);

    await act(async () => picker.props?.onChange("dedicated"));
    await settle();
    expect(picker.props).toMatchObject({ value: "team", disabled: true });
    const callsBefore = rpc.mock.calls.length;

    // The native picker keeps a stale height when the row above restacks.
    textScale.fontScale = 1.353;
    act(() => {
      root?.render(<Computer />);
    });
    await settle();

    expect(statusLabel(view).parentElement?.dataset.direction).toBe("column");
    expect(picker.mounts).toBe(2);
    expect(picker.props).toMatchObject({ value: "team", disabled: true });
    expect(rpc.mock.calls.length).toBe(callsBefore);
    expect(calls("bots/setComputer")).toHaveLength(1);
  });

  it("names the preview as a button", async () => {
    respond(botWorking);
    const view = await render();

    expect(preview(view).getAttribute("role")).toBe("button");
  });

  it("keeps the view-only screen out of the accessibility tree", async () => {
    respond(botWorking);
    const view = await render();

    const screen = view.querySelector("iframe");
    expect(screen?.getAttribute("data-elements-hidden")).toBe("true");
    expect(screen?.getAttribute("data-important")).toBe("no-hide-descendants");
  });

  async function setForeground(value: boolean) {
    foreground.value = value;
    act(() => root?.render(<Computer />));
    await settle();
  }

  it.each([false, true])(
    "unmounts the screen in the background and mounts fresh on return (full window: %s)",
    async (fullWindow) => {
      respond(botWorking);
      const view = await render();
      if (fullWindow) {
        await act(async () => preview(view).click());
        await settle();
      }
      expect(view.querySelectorAll("iframe")).toHaveLength(1);
      const mounted = screens.mounts;

      await setForeground(false);
      expect(view.querySelector("iframe")).toBeNull();
      expect(screens.mounts).toBe(mounted);

      await setForeground(true);
      expect(view.querySelectorAll("iframe")).toHaveLength(1);
      expect(screens.mounts).toBe(mounted + 1);
      expect(Boolean(view.querySelector("section iframe"))).toBe(fullWindow);
    },
  );

  it("stops heartbeats in the background and resumes them on return", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      respond(botWorking);
      await render();
      expect(calls("computer/heartbeat")).toHaveLength(1);
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(calls("computer/heartbeat")).toHaveLength(2);

      await setForeground(false);
      await act(async () => vi.advanceTimersByTime(120_000));
      expect(calls("computer/heartbeat")).toHaveLength(2);

      await setForeground(true);
      expect(calls("computer/heartbeat")).toHaveLength(3);
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(calls("computer/heartbeat")).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the screen accessible in the full window while the user has control", async () => {
    respond({ ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null });
    const view = await render();

    await act(async () => preview(view).click());
    await settle();

    const screens = view.querySelectorAll("iframe");
    expect(screens).toHaveLength(1);
    expect(screens[0]?.getAttribute("data-elements-hidden")).toBe("false");
    expect(screens[0]?.getAttribute("data-important")).toBe("auto");
  });

  it("keeps the desktop above a tabletop fold and the keys below it", async () => {
    folds.regions = [{ x: 0, y: 416, width: 393, height: 20 }];
    respond({ ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null });
    const view = await render();
    await act(async () => preview(view).click());
    await settle();

    const fullWindow = view.querySelector("section");
    expect(
      fullWindow?.querySelector("[data-avoids-keyboard]")?.getAttribute("data-avoids-keyboard"),
    ).toBe("false");
    const lowerHalf = fullWindow?.querySelector('[data-height="436"]');
    expect(lowerHalf?.getAttribute("data-padding-top")).toBe("20");
    expect(lowerHalf?.contains(view.querySelector("[data-keyboard-bar]"))).toBe(true);
    expect(lowerHalf?.querySelector('[data-avoids-keyboard="true"]')).not.toBeNull();
    expect(lowerHalf?.contains(fullWindow?.querySelector("iframe") ?? null)).toBe(false);
  });

  it("keeps the keys under the desktop when flat or only viewing", async () => {
    respond({ ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null });
    const flat = await render();
    await act(async () => preview(flat).click());
    await settle();
    expect(
      flat.querySelector("section [data-avoids-keyboard]")?.getAttribute("data-avoids-keyboard"),
    ).toBe("true");
    expect(flat.querySelector("section [data-height]")).toBeNull();
    act(() => root?.unmount());
    container?.remove();

    folds.regions = [{ x: 0, y: 416, width: 393, height: 20 }];
    respond(botWorking);
    const viewing = await render();
    await act(async () => preview(viewing).click());
    await settle();
    expect(viewing.querySelector("section [data-height]")).toBeNull();
    expect(viewing.querySelector("[data-keyboard-bar]")).toBeNull();
  });

  it("lets the full window's buttons take a tap while the computer keyboard is up", async () => {
    respond({ ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null });
    const view = await render();
    await act(async () => preview(view).click());
    await settle();

    const close = view.querySelector('section [aria-label="Close computer"]');
    const scroll = close?.closest("[data-persist-taps]");
    expect(scroll?.getAttribute("data-persist-taps")).toBe("always");
    expect(scroll?.contains(view.querySelector("[data-keyboard-bar]"))).toBe(true);
  });

  it("closes the keyboard as soon as Hand back is tapped, even if the release fails", async () => {
    const held = { ...botWorking, controlHolder: "user" as const, controlBotId: "bot-1" };
    respond({ ...held, busyBotName: null });
    let fail!: Deferred<never>;
    const base = rpc.getMockImplementation();
    rpc.mockImplementation((method: string, ...rest: unknown[]) => {
      if (method !== "computer/release") return base?.(method, ...rest);
      fail = deferred<never>();
      return fail.promise;
    });
    const view = await render();
    await act(async () => preview(view).click());
    await settle();

    const fullWindow = view.querySelector("section");
    const bar = () => fullWindow?.querySelector<HTMLElement>("[data-keyboard-bar]");
    expect(bar()?.dataset.active).toBe("true");
    const release = Array.from(fullWindow?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "Exit control",
    );
    await act(async () => release?.click());
    expect(calls("computer/release")).toHaveLength(1);
    expect(bar()?.dataset.active).toBe("false");

    await act(async () => fail.reject(new Error("offline")));
    await settle();
    expect(bar()?.dataset.active).toBe("true");
  });

  /** Control this screen takes with Take control; the server's status names its lease. */
  function respondTakingControl() {
    let held = false;
    rpc.mockImplementation(async (method: string) => {
      if (method === "computer/takeover") {
        held = true;
        return { leaseId: "lease-1", expiresAt: new Date().toISOString() };
      }
      if (method === "computer/status") {
        return held
          ? {
              ...botWorking,
              controlHolder: "user",
              controlBotId: "bot-1",
              controlLeaseId: "lease-1",
              busyBotName: null,
            }
          : { ...botWorking, busyBotName: null };
      }
      if (method === "computer/screenUrl") return { url: "https://screen.example.test/embed" };
      return {};
    });
  }

  async function takeControl(view: HTMLElement) {
    await act(async () => takeControlButtons(view)[0]?.click());
    await settle();
  }

  it("hands its lease back when the full window closes, and checks in often while holding it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      respondTakingControl();
      const view = await render();
      await takeControl(view);
      const beats = calls("computer/heartbeat").length;
      await act(async () => vi.advanceTimersByTime(15_000));
      expect(calls("computer/heartbeat").length).toBeGreaterThan(beats);
      expect(calls("computer/release")).toHaveLength(0);

      await act(async () =>
        view.querySelector<HTMLButtonElement>('[aria-label="Close computer"]')?.click(),
      );
      await settle();
      expect(calls("computer/release")).toEqual([
        ["computer/release", { botId: "bot-1", leaseId: "lease-1" }],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands its lease back when the computer screen goes away while open", async () => {
    respondTakingControl();
    const view = await render();
    await takeControl(view);
    act(() => root?.unmount());
    root = undefined;
    expect(calls("computer/release")).toEqual([
      ["computer/release", { botId: "bot-1", leaseId: "lease-1" }],
    ]);
  });

  it("hands back whatever control it holds when Exit control is pressed", async () => {
    respond({ ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null });
    const view = await render();
    await act(async () => preview(view).click());
    await settle();
    const exit = Array.from(view.querySelector("section")?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "Exit control",
    );
    await act(async () => exit?.click());
    await settle();
    expect(calls("computer/release")[0]).toEqual(["computer/release", { botId: "bot-1" }]);
  });

  describe("while in control in the full window", () => {
    const held: ComputerStatus = {
      ...botWorking,
      controlHolder: "user",
      controlBotId: "bot-1",
      controlLeaseId: "lease-1",
      busyBotName: null,
    };
    const viewOnly: ComputerStatus = { ...botWorking, busyBotName: null };

    /** The server ends control on release, and the next status read says so. */
    function respondUntilReleased(status: ComputerStatus) {
      let current = status;
      rpc.mockImplementation(async (method: string) => {
        if (method === "computer/release") {
          current = viewOnly;
          return { ok: true };
        }
        if (method === "computer/status") return current;
        if (method === "computer/screenUrl") return { url: "https://screen.example.test/embed" };
        return {};
      });
    }

    async function openInControl(status: ComputerStatus = held) {
      respondUntilReleased(status);
      const view = await render();
      await act(async () => preview(view).click());
      await settle();
      return view;
    }

    function windowButton(view: HTMLElement, text: string) {
      return Array.from(view.querySelector("section")?.querySelectorAll("button") ?? []).find(
        (button) => button.textContent === text,
      );
    }

    async function pressBack() {
      await act(async () => fullWindow.requestClose?.());
      await settle();
    }

    async function chooseInAlert(text: string) {
      const button = nativeAlerts.shown.at(-1)?.buttons.find((option) => option.text === text);
      expect(button).toBeDefined();
      await act(async () => button?.onPress?.());
      await settle();
    }

    it("hides the header and shows Exit control while in control", async () => {
      const view = await openInControl();
      const window = view.querySelector("section");
      expect(window?.textContent).not.toContain(computerLabel("team", "Basil"));
      expect(windowButton(view, "Take control")).toBeUndefined();
      expect(windowButton(view, "Hand back control")).toBeUndefined();
      expect(windowButton(view, "Exit control")).toBeDefined();
      expect(window?.querySelector('[aria-label="Close computer"]')).not.toBeNull();
    });

    it("shows Skip and I'm done in place of Exit control when the bot asked for help", async () => {
      const view = await openInControl({ ...held, takeoverRequested: true });
      expect(windowButton(view, "Exit control")).toBeUndefined();
      await act(async () => windowButton(view, "I’m done")?.click());
      await settle();
      expect(calls("computer/release")[0]?.[1]).toMatchObject({ botId: "bot-1", reason: "done" });
    });

    it("keeps the shared sign-in notice visible in a shared space", async () => {
      const view = await openInControl({ ...held, shared: true });
      expect(view.querySelector("section")?.textContent).toContain(
        "Sites you sign in to stay signed in for everyone in this space",
      );
    });

    it("can tuck the controls away and bring them back", async () => {
      const view = await openInControl();
      const named = (name: string) =>
        view.querySelector<HTMLButtonElement>(`section [aria-label="${name}"]`);
      await act(async () => named("Hide controls")?.click());
      expect(windowButton(view, "Exit control")).toBeUndefined();
      await act(async () => named("Show controls")?.click());
      expect(windowButton(view, "Exit control")).toBeDefined();
    });

    it("stays open in view-only mode after Exit control", async () => {
      const view = await openInControl();
      await act(async () => windowButton(view, "Exit control")?.click());
      await settle();
      expect(view.querySelector("section iframe")).not.toBeNull();
      expect(view.querySelector("section [data-keyboard-bar]")).toBeNull();
      expect(windowButton(view, "Exit control")).toBeUndefined();
      expect(windowButton(view, "Take control")).toBeDefined();
      expect(view.querySelector("section")?.textContent).toContain(computerLabel("team", "Basil"));
    });

    it("leaves the control view when the read after Exit control fails", async () => {
      const view = await openInControl();
      const answered = rpc.getMockImplementation()!;
      rpc.mockImplementation(async (method: string, ...rest: unknown[]) => {
        if (method === "computer/status" && calls("computer/release").length > 0) {
          throw new Error("offline");
        }
        return answered(method, ...rest);
      });
      await act(async () => windowButton(view, "Exit control")?.click());
      await settle();
      expect(view.querySelector("section iframe")).not.toBeNull();
      expect(windowButton(view, "Exit control")).toBeUndefined();
      expect(view.querySelector("section [data-keyboard-bar]")).toBeNull();
    });

    describe("when the screen was on a control link", () => {
      const controlScreen =
        "https://api.example.test/novnc/session/control/9999999999999.held/embed.html?view_only=false";
      const viewScreen =
        "https://api.example.test/novnc/session/view/9999999999999.after/embed.html?view_only=true";

      /** Holds control on a control link; `afterRelease` runs before each later read answers. */
      function respondOnControlLink(afterRelease?: (method: string) => Promise<void> | void) {
        let released = false;
        rpc.mockImplementation(async (method: string) => {
          if (method === "computer/release") {
            released = true;
            return { ok: true };
          }
          if (released) await afterRelease?.(method);
          if (method === "computer/status") return released ? viewOnly : held;
          if (method === "computer/screenUrl") {
            return { url: released ? viewScreen : controlScreen };
          }
          return {};
        });
      }

      async function openOnControlLink() {
        const view = await render();
        await act(async () => preview(view).click());
        await settle();
        expect(screens.source).toBe(controlScreen);
        return view;
      }

      it("shows the placeholder, not the old link, until the view link arrives", async () => {
        const read = deferred<void>();
        respondOnControlLink((method) =>
          method === "computer/screenUrl" ? read.promise : undefined,
        );
        const view = await openOnControlLink();
        const loaded = screens.loads.length;

        await act(async () => windowButton(view, "Exit control")?.click());
        await settle();
        expect(view.querySelector("section iframe")).toBeNull();
        expect(view.querySelector("section")?.textContent).toContain(
          computerLabel("team", "Basil"),
        );
        expect(view.querySelector("section")?.textContent).not.toContain("Could not load");

        await act(async () => read.resolve());
        await settle();
        expect(screens.source).toBe(viewScreen);
        expect(screens.loads.slice(loaded)).toEqual([viewScreen]);
      });

      it("loads the view link when control passes straight to a teammate", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          let status: ComputerStatus = held;
          rpc.mockImplementation(async (method: string) => {
            if (method === "computer/status") return status;
            if (method === "computer/screenUrl") {
              return { url: status.controlledByOther ? viewScreen : controlScreen };
            }
            return {};
          });
          const view = await openOnControlLink();
          const reads = calls("computer/screenUrl").length;
          const loaded = screens.loads.length;

          status = { ...held, controlledByOther: true, controlLeaseId: undefined };
          await act(async () => vi.advanceTimersByTime(2000));
          await settle();

          expect(calls("computer/screenUrl").length).toBe(reads + 1);
          expect(screens.source).toBe(viewScreen);
          expect(screens.loads.slice(loaded)).toEqual([viewScreen]);
          expect(view.querySelector("section")?.textContent).not.toContain(
            "Connecting to the screen…",
          );
        } finally {
          vi.useRealTimers();
        }
      });

      it.each(["computer/screenUrl", "computer/status"])(
        "keeps it unloaded when %s fails after Exit control",
        async (failing) => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          try {
            let offline = true;
            respondOnControlLink((method) => {
              if (offline && method === failing) throw new Error("offline");
            });
            const view = await openOnControlLink();
            const loaded = screens.loads.length;

            await act(async () => windowButton(view, "Exit control")?.click());
            await settle();
            expect(windowButton(view, "Exit control")).toBeUndefined();
            expect(view.querySelector("section iframe")).toBeNull();
            expect(screens.loads.slice(loaded)).toEqual([]);

            // The next poll reads a link for what this person may do now.
            offline = false;
            await act(async () => vi.advanceTimersByTime(2000));
            await settle();
            expect(screens.source).toBe(viewScreen);
            expect(screens.loads.slice(loaded)).toEqual([viewScreen]);
          } finally {
            vi.useRealTimers();
          }
        },
      );
    });

    it("keeps newer control when an old alert's answer is followed by a failed read", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const newer = { ...held, takeoverRequested: true, controlLeaseId: "lease-2" };
        let status: ComputerStatus = { ...held, takeoverRequested: true };
        rpc.mockImplementation(async (method: string) => {
          if (method === "computer/status") {
            if (calls("computer/release").some(([, input]) => input.reason)) {
              throw new Error("offline");
            }
            return status;
          }
          if (method === "computer/screenUrl") return { url: "https://screen.example.test/embed" };
          return { ok: true };
        });
        const view = await render();
        await act(async () => preview(view).click());
        await settle();
        await pressBack();

        // The same person took control again on another device while the alert stayed open.
        status = newer;
        await act(async () => vi.advanceTimersByTime(2000));
        await settle();

        await chooseInAlert("I’m done");
        expect(calls("computer/release").at(-1)?.[1]).toEqual({
          botId: "bot-1",
          reason: "done",
          leaseId: "lease-1",
        });
        expect(calls("computer/release").some(([, input]) => input.leaseId === "lease-2")).toBe(
          false,
        );
        expect(windowButton(view, "I’m done")).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves the window when Close is pressed", async () => {
      const view = await openInControl();
      await act(async () =>
        view.querySelector<HTMLButtonElement>('section [aria-label="Close computer"]')?.click(),
      );
      await settle();
      expect(view.querySelector("section")).toBeNull();
    });

    it("asks before Android Back leaves control", async () => {
      const view = await openInControl();
      await pressBack();
      expect(nativeAlerts.shown).toHaveLength(1);
      expect(nativeAlerts.shown[0]?.title).toBe("Exit control?");
      expect(nativeAlerts.shown[0]?.options).toEqual({ cancelable: true });
      expect(nativeAlerts.shown[0]?.buttons.map((button) => button.text)).toEqual([
        "Cancel",
        "Exit control",
      ]);
      expect(calls("computer/release")).toEqual([]);

      await chooseInAlert("Cancel");
      expect(calls("computer/release")).toEqual([]);
      expect(windowButton(view, "Exit control")).toBeDefined();

      await pressBack();
      await chooseInAlert("Exit control");
      expect(calls("computer/release")[0]).toEqual([
        "computer/release",
        { botId: "bot-1", leaseId: "lease-1" },
      ]);
      expect(view.querySelector("section iframe")).not.toBeNull();
      expect(windowButton(view, "Take control")).toBeDefined();
    });

    it("offers Skip, I'm done and Cancel on Back when the bot asked for help", async () => {
      const view = await openInControl({ ...held, takeoverRequested: true });
      await pressBack();
      expect(nativeAlerts.shown[0]?.buttons.map((button) => button.text)).toEqual([
        "Cancel",
        "Skip",
        "I’m done",
      ]);
      await chooseInAlert("Skip");
      expect(calls("computer/release")[0]).toEqual([
        "computer/release",
        { botId: "bot-1", reason: "skipped", leaseId: "lease-1" },
      ]);
      expect(view.querySelector("section iframe")).not.toBeNull();
    });

    it("closes the phone keyboard on the first Back and asks on the second", async () => {
      await openInControl();
      phoneKeyboard.closeKeyboard.mockReturnValueOnce(true);
      await pressBack();
      expect(phoneKeyboard.closeKeyboard).toHaveBeenCalledTimes(1);
      expect(nativeAlerts.shown).toEqual([]);

      await pressBack();
      expect(nativeAlerts.shown).toHaveLength(1);
    });

    it("does not ask again on Back while control is already ending", async () => {
      const view = await openInControl();
      const answer = deferred<{ ok: true }>();
      const answered = rpc.getMockImplementation()!;
      rpc.mockImplementation((method: string, ...rest: unknown[]) =>
        method === "computer/release" ? answer.promise : answered(method, ...rest),
      );
      await act(async () => windowButton(view, "Exit control")?.click());
      await pressBack();
      expect(nativeAlerts.shown).toEqual([]);
      await act(async () => answer.resolve({ ok: true }));
      await settle();
    });

    it("closes a view-only window on Back without asking", async () => {
      respond(viewOnly);
      const view = await render();
      await act(async () => preview(view).click());
      await settle();
      await pressBack();
      expect(nativeAlerts.shown).toEqual([]);
      expect(view.querySelector("section")).toBeNull();
    });

    it("keeps the screen awake only while in control", async () => {
      respondUntilReleased(held);
      const view = await render();
      // Holding control with the window closed, or watching in it, is not a reason to stay awake.
      expect(awake.tags.size).toBe(0);
      await act(async () => preview(view).click());
      await settle();
      expect([...awake.tags]).toEqual(["rakazo-computer-control"]);

      await act(async () => windowButton(view, "Exit control")?.click());
      await settle();
      expect(view.querySelector("section")).not.toBeNull();
      expect(awake.tags.size).toBe(0);
    });

    it("turns off WebView scrolling, bounce and page zoom in control", async () => {
      await openInControl();
      expect(webView.props).toMatchObject({
        scrollEnabled: false,
        bounces: false,
        overScrollMode: "never",
        setBuiltInZoomControls: false,
        setDisplayZoomControls: false,
      });
    });
  });

  it("loads the screen again when the app returns from the background", async () => {
    respond({ ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null });
    const view = await render();
    await act(async () => preview(view).click());
    await settle();
    const opened = screens.mounts;

    const emit = async (state: string) => {
      await act(async () => {
        for (const listener of appState.listeners) listener(state);
      });
      await settle();
    };
    await emit("inactive");
    await emit("active");
    expect(screens.mounts).toBe(opened);

    await emit("background");
    await emit("active");
    expect(screens.mounts).toBe(opened + 1);
    expect(view.querySelector("section iframe")?.getAttribute("data-elements-hidden")).toBe(
      "false",
    );
  });
  describe("when a connected screen drops", () => {
    // A screen through the web server's proxy, which answers the status-only probe.
    async function openScreen(
      screenUrl = "https://api.example.test/novnc/session/control/1.t/vnc.html",
    ) {
      respond(
        { ...botWorking, controlHolder: "user", controlBotId: "bot-1", busyBotName: null },
        screenUrl,
      );
      const view = await render();
      await act(async () => preview(view).click());
      await settle();
      return view;
    }
    async function post(data: string, url = screens.source) {
      await act(async () => screens.onMessage?.({ nativeEvent: { data, url } }));
      await settle();
    }
    async function load() {
      await act(async () => screens.onLoadStart?.());
    }
    const wait = (ms: number) =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      });

    it("loads the screen again by itself, a second after the drop", async () => {
      const fetchStub = vi.fn(async () => ({ status: 200 }) as Response);
      vi.stubGlobal("fetch", fetchStub);
      await openScreen();
      await load();
      await post('{"rakazoScreen":"connected"}');
      const opened = screens.mounts;
      await post('{"rakazoScreen":"disconnected"}');
      expect(screens.mounts).toBe(opened);
      await wait(1100);
      await settle();
      expect(screens.mounts).toBe(opened + 1);
      expect(fetchStub).toHaveBeenCalledTimes(1);
      // It asks the server's status-only probe, never the computer's page itself.
      expect(String((fetchStub.mock.calls[0] as unknown[])[0])).toContain("rakazo_probe=1");

      // A second drop of a connection that only flashed up reconnects too, waiting twice
      // as long this time.
      await load();
      await post('{"rakazoScreen":"connected"}');
      await post('{"rakazoScreen":"disconnected"}');
      await wait(1100);
      await settle();
      expect(screens.mounts).toBe(opened + 1);
      await wait(1100);
      await settle();
      expect(screens.mounts).toBe(opened + 2);
    });

    it("keeps one reconnect while its reload is still on its way", async () => {
      const fetchStub = vi.fn(async () => ({ status: 200 }) as Response);
      vi.stubGlobal("fetch", fetchStub);
      await openScreen();
      await load();
      await post('{"rakazoScreen":"connected"}');
      const opened = screens.mounts;
      // The reconnect's refresh answers slowly; the dying page reports the same drop again
      // while that one reload is still loading.
      const original = rpc.getMockImplementation()!;
      let hangNext: ((resolve: () => void) => void) | undefined;
      let release: (() => void) | undefined;
      rpc.mockImplementation(async (method: string, ...args: unknown[]) => {
        if (method === "computer/screenUrl" && hangNext) {
          const hang = hangNext;
          hangNext = undefined;
          await new Promise<void>((resolve) => hang(resolve));
        }
        return original(method, ...args);
      });
      hangNext = (resolve) => {
        release = resolve;
      };
      await post('{"rakazoScreen":"disconnected"}');
      await wait(1100);
      await settle();
      expect(screens.mounts).toBe(opened);
      await post('{"rakazoScreen":"failed"}');
      await act(async () => release?.());
      await settle();
      expect(screens.mounts).toBe(opened + 1);
      // The repeated report must not have started a second reload.
      await wait(1100);
      await settle();
      expect(screens.mounts).toBe(opened + 1);
    });

    it("waits for a screen the API can't check yet before loading it again", async () => {
      const statuses = [503, 503, 200];
      const fetchStub = vi.fn(async () => ({ status: statuses.shift() ?? 200 }) as Response);
      vi.stubGlobal("fetch", fetchStub);
      await openScreen();
      await load();
      await post('{"rakazoScreen":"connected"}');
      const opened = screens.mounts;
      await post('{"rakazoScreen":"disconnected"}');
      await wait(2200);
      await settle();
      // Still waiting: two unavailable answers, no reload yet.
      expect(screens.mounts).toBe(opened);
      await wait(1100);
      await settle();
      expect(fetchStub).toHaveBeenCalledTimes(3);
      expect(screens.mounts).toBe(opened + 1);
    });

    it("stops waiting when the screen is closed", async () => {
      const fetchStub = vi.fn(async () => ({ status: 503 }) as Response);
      vi.stubGlobal("fetch", fetchStub);
      const view = await openScreen();
      await load();
      await post('{"rakazoScreen":"connected"}');
      await post('{"rakazoScreen":"disconnected"}');
      await wait(1100);
      await settle();
      const asked = fetchStub.mock.calls.length;
      await act(async () =>
        view.querySelector<HTMLButtonElement>('[aria-label="Close computer"]')?.click(),
      );
      await settle();
      await wait(2200);
      expect(fetchStub.mock.calls.length).toBeLessThanOrEqual(asked + 1);
    });

    it("probes a screen the web server serves on another port than the API", async () => {
      // The default setup: the app talks to the API on :3100, and screens are sealed for the
      // web server on :5173.
      apiBase.current = "http://192.168.1.10:3100";
      try {
        const fetchStub = vi.fn(async () => ({ status: 204 }) as Response);
        vi.stubGlobal("fetch", fetchStub);
        await openScreen("http://192.168.1.10:5173/novnc/session/control/1.t/vnc.html");
        await load();
        await post('{"rakazoScreen":"connected"}');
        const opened = screens.mounts;
        await post('{"rakazoScreen":"disconnected"}');
        await wait(1100);
        await settle();
        expect(String((fetchStub.mock.calls[0] as unknown[])[0])).toBe(
          "http://192.168.1.10:5173/novnc/session/control/1.t/vnc.html?rakazo_probe=1",
        );
        expect(screens.mounts).toBe(opened + 1);
      } finally {
        apiBase.current = "https://api.example.test";
      }
    });

    it("loads a screen outside the proxy again without probing it", async () => {
      const fetchStub = vi.fn(async () => ({ status: 200 }) as Response);
      vi.stubGlobal("fetch", fetchStub);
      await openScreen("https://screen.example.test/embed");
      await load();
      await post('{"rakazoScreen":"connected"}');
      const opened = screens.mounts;
      await post('{"rakazoScreen":"disconnected"}');
      await wait(1100);
      await settle();
      expect(screens.mounts).toBe(opened + 1);
      expect(fetchStub).not.toHaveBeenCalled();
    });

    it("only hears states from the screen's own page", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ status: 200 }) as Response),
      );
      await openScreen();
      await load();
      const opened = screens.mounts;
      await post('{"rakazoScreen":"connected"}', "https://elsewhere.example.test/page");
      await post('{"rakazoScreen":"disconnected"}', "https://elsewhere.example.test/page");
      await post('{"rakazoScreen":"connected"}', undefined as unknown as string);
      await wait(1100);
      await settle();
      expect(screens.mounts).toBe(opened);
    });

    it("doesn't reload a screen that never connected or posted something else", async () => {
      await openScreen();
      await load();
      const opened = screens.mounts;
      await post('{"rakazoScreen":"disconnected"}');
      await post('{"rakazoScreen":"connected","detail":"x"}');
      await post('{"rakazoScreen":"disconnected"}');
      await post('{"rakazoScreen":"reconnect"}');
      await post("not json");
      await wait(1100);
      await settle();
      expect(screens.mounts).toBe(opened);
    });
  });

  describe("while the computer boots", () => {
    const stopped: ComputerStatus = { ...botWorking, state: "stopped", busyBotName: null };
    const idle: ComputerStatus = { ...botWorking, busyBotName: null };
    let status: ComputerStatus;
    let boots: { resolve: () => void; reject: (error: Error) => void }[];

    beforeEach(() => {
      boots = [];
      status = stopped;
      rpc.mockImplementation(async (method: string) => {
        if (method === "computer/status") return status;
        if (method === "computer/screenUrl")
          return { url: status.state === "running" ? "https://screen.example.test/embed" : null };
        if (method === "computer/boot")
          return new Promise<void>((resolve, reject) => boots.push({ resolve, reject }));
        return {};
      });
    });

    function previewButton(view: HTMLElement) {
      const element = view.querySelector<HTMLButtonElement>('button[role="button"]');
      if (!element) throw new Error("missing preview");
      return element;
    }

    function tryAgain(view: HTMLElement) {
      return Array.from(view.querySelectorAll("button")).find(
        (button) => button.textContent === "Try again",
      );
    }

    async function finishBoot(next: ComputerStatus) {
      status = next;
      await act(async () => boots.at(-1)?.resolve());
      await settle();
    }

    it("shows the boot in the preview, without covering Back, and blocks a second start", async () => {
      const view = await render();

      expect(calls("computer/boot")).toHaveLength(1);
      expect(view.querySelector("section")).toBeNull();
      expect(view.querySelector("progress")?.getAttribute("data-size")).toBe("large");
      expect(view.textContent).toContain("Booting live desktop…");
      expect(previewButton(view).disabled).toBe(true);
      expect(previewButton(view).getAttribute("aria-label")).toBe("Booting live desktop…");
      expect(previewButton(view).getAttribute("aria-busy")).toBe("true");
      expect(takeControlButtons(view)[0]?.disabled).toBe(true);
      expect(picker.props?.disabled).toBe(true);

      await finishBoot(idle);

      expect(view.querySelector("section")).toBeNull();
      expect(view.querySelector("progress")).toBeNull();
      expect(view.querySelector("iframe")).not.toBeNull();
      expect(preview(view).disabled).toBe(false);
      expect(takeControlButtons(view)[0]?.disabled).toBe(false);
      expect(picker.props?.disabled).toBe(false);
    });

    it("opens the full window once a tapped boot finishes", async () => {
      status = { ...stopped, state: "suspended" };
      const view = await render();
      expect(calls("computer/boot")).toEqual([]);

      await act(async () => preview(view).click());
      await settle();
      expect(view.querySelector("section")).toBeNull();
      expect(view.querySelector("progress")).not.toBeNull();

      await finishBoot(idle);

      expect(view.querySelector("section")).not.toBeNull();
      expect(calls("computer/takeover")).toEqual([]);
    });

    it("leaves the boot to finish on the server when the screen closes", async () => {
      await render();
      expect(calls("computer/boot")).toHaveLength(1);
      act(() => root?.unmount());
      root = undefined;
      const callsBefore = rpc.mock.calls.length;

      status = idle;
      await act(async () => boots[0]?.resolve());
      await settle();

      expect(rpc.mock.calls.length).toBe(callsBefore);
    });

    it.each([
      new Error("Internal server error"),
      Object.assign(new Error("Service failed"), { status: 500 }),
      new Error("HTTP 503 Service unavailable"),
      new Error("Network request failed"),
      new Error("Request timed out"),
    ])("shows friendly recovery for %s", async (error) => {
      const view = await render();
      await act(async () => boots[0]?.reject(error));
      await settle();

      const title = Array.from(view.querySelectorAll("[data-color]")).find(
        (element) => element.textContent === "Couldn't start the computer",
      );
      expect(title?.getAttribute("data-color")).toBe("destructive");
      expect(view.textContent).toContain(
        "Something went wrong while it was starting. Try again in a moment.",
      );
      expect(view.textContent).not.toContain(error.message);
      expect(tryAgain(view)?.getAttribute("data-prominence")).toBe("primary");
      expect(tryAgain(view)?.getAttribute("data-size")).toBe("default");
      expect(tryAgain(view)?.disabled).toBe(false);
    });

    it.each([
      new Error("Network request failed"),
      Object.assign(new Error("Service failed"), { status: 500 }),
    ])("explains retry after a running computer's reconnect fails: %s", async (error) => {
      status = idle;
      const view = await render();
      expect(calls("computer/boot")).toHaveLength(1);
      await act(async () => boots[0]?.reject(error));
      await settle();

      expect(view.textContent).not.toContain("Couldn't start the computer");
      expect(view.textContent).toContain(
        "Something went wrong while it was starting. Try again in a moment.",
      );
      expect(tryAgain(view)?.disabled).toBe(false);
    });

    it("offers Upgrade instead of Try again once the computer hours are spent", async () => {
      const view = await render();
      await act(async () => boots[0]?.reject(new Error(COMPUTER_ALLOWANCE_USED_ERROR)));
      await settle();

      expect(view.textContent).toContain(COMPUTER_ALLOWANCE_USED_ERROR);
      expect(view.textContent).not.toContain("Couldn't start the computer");
      expect(tryAgain(view)).toBeUndefined();
      const upgrade = Array.from(view.querySelectorAll("button")).find(
        (button) => button.textContent === "Upgrade",
      );
      await act(async () => upgrade?.click());
      expect(routerPush).toHaveBeenCalledWith("/billing");
    });

    it("offers Try again after a failed boot", async () => {
      const view = await render();
      expect(tryAgain(view)).toBeUndefined();

      await act(async () => boots[0]?.reject(new Error("Computer is busy")));
      await settle();

      expect(view.textContent).toContain("Computer is busy");
      expect(view.querySelector("progress")).toBeNull();
      expect(preview(view).disabled).toBe(false);
      expect(tryAgain(view)).toBeDefined();

      await act(async () => tryAgain(view)?.click());
      await settle();
      expect(calls("computer/boot")).toHaveLength(2);
      expect(tryAgain(view)).toBeUndefined();
      expect(view.textContent).not.toContain("Computer is busy");
      expect(view.querySelector("progress")).not.toBeNull();

      await finishBoot(idle);
      expect(view.textContent).not.toContain("Computer is busy");
      expect(view.querySelector("iframe")).not.toBeNull();
    });

    it("names the bot using the computer when a boot is refused as busy", async () => {
      const view = await render();
      status = { ...status, busyBotName: "Atlas" };
      await act(async () =>
        boots[0]?.reject(Object.assign(new Error("Computer is busy"), { code: "COMPUTER_BUSY" })),
      );
      await settle();

      expect(view.textContent).toContain("Atlas is using it");
      expect(view.textContent).not.toContain("Couldn't start the computer");
      expect(view.textContent).not.toContain("Computer is busy");
      expect(tryAgain(view)).toBeUndefined();
    });

    it("keeps a failed boot's error and Try again through later status checks", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const view = await render();
        await act(async () => boots[0]?.reject(new Error("Computer is busy")));
        await settle();

        // The next poll reads a stopped computer with no screen and no error of its own.
        await act(async () => vi.advanceTimersByTime(2000));
        await settle();
        expect(calls("computer/screenUrl").length).toBeGreaterThan(0);
        expect(view.textContent).toContain("Computer is busy");
        expect(tryAgain(view)).toBeDefined();

        status = { ...stopped, state: "error" };
        await act(async () => vi.advanceTimersByTime(2000));
        await settle();
        expect(view.textContent).toContain("Computer failed to boot");
        expect(tryAgain(view)).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("drops Try again once a later status shows the computer running", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const view = await render();
        await act(async () => boots[0]?.reject(new Error("Computer is busy")));
        await settle();
        expect(tryAgain(view)).toBeDefined();

        // Another client started it.
        status = idle;
        await act(async () => vi.advanceTimersByTime(2000));
        await settle();
        expect(view.querySelector("iframe")).not.toBeNull();
        expect(tryAgain(view)).toBeUndefined();
        expect(calls("computer/boot")).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("reports a takeover that times out on a running computer", async () => {
      status = idle;
      const base = rpc.getMockImplementation()!;
      rpc.mockImplementation((method: string, ...rest: unknown[]) =>
        method === "computer/takeover"
          ? Promise.reject(
              Object.defineProperty(new Error("Request timed out"), "name", {
                value: "TimeoutError",
              }),
            )
          : base(method, ...rest),
      );
      const view = await render();
      await act(async () => boots[0]?.resolve());
      await settle();
      expect(view.querySelector("iframe")).not.toBeNull();
      const bootsBefore = calls("computer/boot").length;

      await act(async () => takeControlButtons(view)[0]?.click());
      await settle();

      expect(calls("computer/takeover")).toHaveLength(1);
      expect(calls("computer/boot")).toHaveLength(bootsBefore);
      expect(view.textContent).toContain("Request timed out");
      expect(view.textContent).not.toContain("Couldn't start the computer");
      expect(tryAgain(view)).toBeUndefined();
      expect(view.querySelector("section")).toBeNull();
    });

    it("keeps and later hands back a Take control the server granted after timing out", async () => {
      status = idle;
      const base = rpc.getMockImplementation()!;
      rpc.mockImplementation((method: string, ...rest: unknown[]) => {
        if (method !== "computer/takeover") return base(method, ...rest);
        // The server granted control after the app stopped waiting for the answer.
        status = {
          ...idle,
          controlHolder: "user",
          controlBotId: "bot-1",
          controlLeaseId: "lease-1",
        };
        return Promise.reject(
          Object.defineProperty(new Error("Request timed out"), "name", {
            value: "TimeoutError",
          }),
        );
      });
      const view = await render();
      await act(async () => boots[0]?.resolve());
      await settle();

      await act(async () => takeControlButtons(view)[0]?.click());
      await settle();
      expect(view.textContent).not.toContain("Request timed out");
      expect(view.querySelector("section")).not.toBeNull();

      await act(async () =>
        view.querySelector<HTMLButtonElement>('[aria-label="Close computer"]')?.click(),
      );
      await settle();
      expect(calls("computer/release")).toContainEqual([
        "computer/release",
        { botId: "bot-1", leaseId: "lease-1" },
      ]);
    });

    it("keeps following the boot after the request times out", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const view = await render();
        const timeout = Object.defineProperty(new Error("Request timed out"), "name", {
          value: "TimeoutError",
        });
        status = { ...stopped, state: "booting" };
        await act(async () => boots[0]?.reject(timeout));
        await settle();

        expect(view.textContent).not.toContain("Request timed out");
        expect(view.textContent).not.toContain("Could not reach the server");
        expect(tryAgain(view)).toBeUndefined();

        await act(async () => vi.advanceTimersByTime(2000));
        await settle();
        expect(view.querySelector("progress")).not.toBeNull();
        expect(view.textContent).toContain("Booting live desktop…");

        status = idle;
        await act(async () => vi.advanceTimersByTime(2000));
        await settle();
        expect(view.querySelector("progress")).toBeNull();
        expect(view.querySelector("iframe")).not.toBeNull();
        expect(calls("computer/boot")).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
