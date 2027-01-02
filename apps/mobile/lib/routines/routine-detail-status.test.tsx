// @vitest-environment ctrl-dom
import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import RoutineDetail from "../../app/routine";
import { queryClient, rpcQuery } from "../query/query";
import { WebhookKeyForbiddenError } from "./routine-draft";

const state = vi.hoisted(() => ({
  useBotRoutines: vi.fn(),
  saveBotRoutine: vi.fn(),
  removeBotRoutine: vi.fn(),
  back: vi.fn(),
  alert: vi.fn(),
  blur: undefined as (() => void) | undefined,
  hardwareBack: undefined as (() => boolean) | undefined,
  params: { botId: "bot-1", routineId: "routine-1", origin: "profile" },
}));
const element =
  (tag: string) =>
  ({ children }: { children?: ReactNode }) =>
    createElement(tag, null, children);

vi.mock("./routine-store", () => ({
  useBotRoutines: state.useBotRoutines,
  saveBotRoutine: state.saveBotRoutine,
  removeBotRoutine: state.removeBotRoutine,
  setRoutineActive: vi.fn(),
}));
vi.mock("../native/native-controls", () => ({ iosAtLeast: () => false }));
vi.mock("../api/api", () => ({
  rpc: vi.fn(),
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../native/native", () => ({ native: {}, useMobileTokens: () => ({}) }));
vi.mock("./cron", () => ({ cronLabels: () => ({}) }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../api/user-error", () => ({
  errorText: (cause: unknown, fallback: string) =>
    cause instanceof Error && cause.message ? cause.message : fallback,
}));
vi.mock("./routine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./routine")>()),
  deviceTimeZone: () => "UTC",
  routineTriggerRows: (routine: { webhookEnabled?: boolean }) => [
    "Every day at 9:00 AM",
    ...(routine.webhookEnabled ? ["Webhook"] : []),
  ],
  routineWebTriggers: (routine: { webhookEnabled?: boolean; messageProvider?: string | null }) => [
    ...(routine.webhookEnabled ? [{ key: "webhookEnabled", label: "Webhook" }] : []),
    ...(routine.messageProvider ? [{ key: "messageProvider", label: "Chat" }] : []),
  ],
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({ children, footer }: { children?: ReactNode; footer?: string }) =>
    createElement("div", null, children, footer),
  SettingsLabel: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
  SettingsInputRow: () => null,
  SettingsRow: ({
    title,
    value,
    onPress,
    trailing,
  }: {
    title: string;
    value?: string;
    onPress?: () => void;
    trailing?: ReactNode;
  }) => [
    createElement("button", { key: "row", type: "button", onClick: onPress }, title, value),
    trailing,
  ],
  SettingsSwitch: () => null,
}));
vi.mock("../../components/ui/menu-picker", () => {
  const menu = ({
    choices,
    onChange,
    children,
  }: {
    choices: Array<{ key: string; label: string }>;
    onChange: (key: string) => void;
    children?: ReactNode;
  }) => [
    children,
    ...choices.map((choice) =>
      createElement(
        "button",
        { key: choice.key, type: "button", onClick: () => onChange(choice.key) },
        choice.label,
      ),
    ),
  ];
  return { MenuPickerMenu: menu, MenuPicker: menu };
});
vi.mock("../../components/thread/routine-event-row", () => ({
  WebhookKeyButton: () => createElement("span", null, "Show webhook key"),
}));
vi.mock("../../components/ui/growing-text-input", () => ({ GrowingTextInput: () => null }));
vi.mock("../../components/routines/routine-end-date", () => ({ RoutineEndDate: () => null }));
vi.mock("../../components/routines/routine-email-trigger", () => ({
  RoutineEmailTrigger: () => null,
}));
vi.mock("../../components/bots/bot-email", () => ({
  useBotEmail: () => ({ address: null, ownerDomain: "", setAddress: () => undefined }),
  useBotEmailRows: () => [],
}));
vi.mock("../../components/routines/routine-schedule-editor", () => ({
  RoutineScheduleEditor: () => null,
}));
vi.mock("../../components/native/glass-icon-button", () => ({ GlassIconButton: () => null }));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => createElement("button", { type: "button", disabled, onClick: onPress }, label),
}));
vi.mock("../../components/routines/routine-run-history", () => ({ RoutineRunHistory: () => null }));
vi.mock("expo-router", () => ({
  Stack: {
    Screen: ({ options }: { options?: { headerRight?: () => ReactNode } }) =>
      options?.headerRight?.() ?? null,
  },
  useLocalSearchParams: () => state.params,
  // Screen reads refetch on focus too; only the effect that cleans up on blur is kept.
  useFocusEffect: (effect: () => (() => void) | undefined) =>
    useEffect(() => {
      const blur = effect();
      if (blur) state.blur = blur;
      return blur;
    }, [effect]),
  useRouter: () => ({ push: vi.fn(), back: state.back }),
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: state.alert },
  AppState: { currentState: "active", addEventListener: () => ({ remove: vi.fn() }) },
  BackHandler: {
    addEventListener: (_: string, handler: () => boolean) => {
      state.hardwareBack = handler;
      return { remove: vi.fn() };
    },
  },
  ScrollView: (props: { children?: ReactNode }) => element("div")(props),
  View: (props: { children?: ReactNode }) => element("div")(props),
  Text: (props: { children?: ReactNode }) => element("span")(props),
}));

let root: Root;
let container: HTMLDivElement;
const routine = {
  id: "routine-1",
  name: "Report",
  prompt: "Prepare the report.",
  crons: ["0 9 * * *"],
  active: true,
  nextRunAt: "2026-11-05T09:00:00.000Z",
  scheduleDelayed: true,
  eventFilters: {},
};

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.back.mockReset();
  state.alert.mockReset();
  state.removeBotRoutine.mockReset();
  state.saveBotRoutine.mockReset().mockImplementation(async () => routine);
  state.params = { botId: "bot-1", routineId: "routine-1", origin: "profile" };
  state.useBotRoutines
    .mockReset()
    .mockReturnValue({ routines: [routine], failedSinceShown: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(RoutineDetail)));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("refreshes recovered and newly delayed status while the detail stays open", async () => {
  expect(container.textContent).toContain("Schedule delayed");
  state.useBotRoutines.mockReturnValue({ routines: [{ ...routine, scheduleDelayed: false }] });
  await act(async () => root.render(createElement(RoutineDetail)));
  expect(container.textContent).not.toContain("Schedule delayed");
  state.useBotRoutines.mockReturnValue({ routines: [routine] });
  await act(async () => root.render(createElement(RoutineDetail)));
  expect(container.textContent).toContain("Schedule delayed");
});

it("shows another member's routine with its owner and a copy in place of the editor", async () => {
  state.useBotRoutines.mockReturnValue({
    routines: [{ ...routine, editable: false, runsAs: { name: "Dana", isViewer: false } }],
  });
  await act(async () => root.render(createElement(RoutineDetail)));
  expect(container.textContent).toContain("Prepare the report.");
  expect(container.textContent).toContain("OwnerDana");
  expect(container.textContent).toContain("Make a copy");
  expect(container.textContent).not.toContain("Edit routine");
});

it("names no owner on the viewer's own routine", async () => {
  state.useBotRoutines.mockReturnValue({
    routines: [{ ...routine, editable: true, runsAs: { name: "Riley", isViewer: true } }],
  });
  await act(async () => root.render(createElement(RoutineDetail)));
  expect(container.textContent).not.toContain("Owner");
  expect(container.textContent).toContain("Edit routine");
});

it("uses the shared routine store with focus-scoped polling enabled", () => {
  expect(state.useBotRoutines).toHaveBeenCalledWith("bot-1");
});

async function press(label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );
  expect(button).toBeDefined();
  await act(async () => button?.click());
}

it("changes the routine's model and effort through the editor and restores the bot choice", async () => {
  const saved = {
    ...routine,
    modelProvider: "openai-compatible",
    modelId: "deep",
    thinkingLevel: "high",
  };
  const read = rpcQuery("models/credentials");
  const catalog = rpcQuery("models/list");
  try {
    state.useBotRoutines.mockReturnValue({ routines: [saved] });
    await act(async () => {
      queryClient.setQueryData(read.queryKey, [
        {
          id: "connection",
          provider: "openai-compatible",
          hasKey: true,
          isDefault: false,
          label: "Server",
          enabledModelIds: ["fast", "deep"],
          modelLabels: { fast: "Brief", deep: "Report" },
          modelSettings: { fast: { reasoning: true }, deep: { reasoning: true } },
          modelThinkingLevels: { fast: ["off", "low"], deep: ["high"] },
        },
      ]);
      queryClient.setQueryData(catalog.queryKey, []);
      root.render(createElement(RoutineDetail));
    });
    expect(container.textContent).toContain("ThinkingHigh");
    await press("Edit routine");
    await press("Brief (Server)");
    await press("Off");
    await press("Save");
    expect(state.saveBotRoutine).toHaveBeenCalledWith(
      "bot-1",
      {
        update: {
          routineId: routine.id,
          modelProvider: "openai-compatible",
          modelId: "fast",
          thinkingLevel: "off",
        },
      },
      expect.anything(),
    );
    await press("Edit routine");
    await press("Bot's model");
    await press("Save");
    expect(state.saveBotRoutine).toHaveBeenLastCalledWith(
      "bot-1",
      {
        update: {
          routineId: routine.id,
          modelProvider: null,
          modelId: null,
          thinkingLevel: null,
        },
      },
      expect.anything(),
    );
  } finally {
    queryClient.removeQueries({ queryKey: read.queryKey });
    queryClient.removeQueries({ queryKey: catalog.queryKey });
  }
});

it("adds a webhook, makes the bot's key on save, then saves the trigger", async () => {
  await press("Edit routine");
  await press("Webhook");
  expect(container.textContent).toContain("Remove Webhook");
  await press("Save");
  expect(state.saveBotRoutine).toHaveBeenCalledWith(
    "bot-1",
    {
      update: {
        routineId: "routine-1",
        expectedSubscriptions: [],
        subscriptions: [{ kind: "webhook" }],
      },
    },
    { addsWebhook: true },
  );
});

it("confirms before removing a chat app whose message filter would go with it", async () => {
  const chatted = {
    ...routine,
    messageProvider: "slack",
    eventFilters: { chat: { contains: ["invoice"] } },
  };
  state.useBotRoutines.mockReturnValue({ routines: [chatted] });
  state.saveBotRoutine.mockImplementation(async () => chatted);
  await press("Edit routine");
  await press("Remove Chat");
  expect(container.textContent).toContain("Remove Chat");
  const [title, , buttons] = state.alert.mock.calls.at(-1) as [
    string,
    string,
    Array<{ text: string; onPress?: () => void }>,
  ];
  expect(title).toBe("Remove Chat?");
  await act(async () => buttons.find((button) => button.text === "Remove")?.onPress?.());
  expect(container.textContent).not.toContain("Remove Chat");
  await press("Save");
  expect(state.saveBotRoutine).toHaveBeenCalledWith(
    "bot-1",
    {
      update: {
        routineId: "routine-1",
        expectedSubscriptions: [{ kind: "chat", provider: "slack", contains: ["invoice"] }],
        subscriptions: [],
      },
    },
    { addsWebhook: false },
  );
});

it("keeps Use my computer on when a webhook is added", async () => {
  const approved = { ...routine, useComputer: true };
  state.useBotRoutines.mockReturnValue({ routines: [approved] });
  await act(async () => root.render(createElement(RoutineDetail)));
  await press("Edit routine");
  await press("Webhook");
  await press("Save");
  expect(state.saveBotRoutine).toHaveBeenCalledWith(
    "bot-1",
    {
      update: {
        routineId: "routine-1",
        expectedSubscriptions: [],
        subscriptions: [{ kind: "webhook" }],
      },
    },
    { addsWebhook: true },
  );
});

it("says only the bot's creator can make its key when key provisioning is refused", async () => {
  state.saveBotRoutine.mockRejectedValue(new WebhookKeyForbiddenError());
  await press("Edit routine");
  await press("Webhook");
  await press("Save");
  expect(container.textContent).toContain("Only the bot's creator can set its webhook key.");
});

it("shows the routine error instead of the webhook key message when routine save is refused", async () => {
  state.saveBotRoutine.mockRejectedValue(
    Object.assign(new Error("Only the bot creator can enable webhook triggers."), {
      code: "FORBIDDEN",
    }),
  );
  await press("Edit routine");
  await press("Webhook");
  await press("Save");
  expect(container.textContent).toContain("Only the bot creator can enable webhook triggers.");
  expect(container.textContent).not.toContain("Only the bot's creator can set its webhook key.");
});

it("offers the webhook key on another member's routine, for the bot's creator", async () => {
  state.useBotRoutines.mockReturnValue({
    routines: [{ ...routine, webhookEnabled: true, editable: false }],
  });
  await act(async () => root.render(createElement(RoutineDetail)));
  expect(container.textContent).toContain("Show webhook key");
});

async function startDelete() {
  const held = deferred();
  state.removeBotRoutine.mockReturnValue(held.promise);
  await press("Edit routine");
  await press("Delete routine");
  await act(async () =>
    state.alert.mock.calls
      .at(-1)?.[2]
      .find((button: { text: string }) => button.text === "Delete")
      .onPress(),
  );
  return held.resolve;
}

it("goes back when deletion finishes in the original detail", async () => {
  const resolve = await startDelete();
  await act(async () => resolve());
  expect(state.back).toHaveBeenCalledTimes(1);
});

it("does not navigate after the detail loses focus", async () => {
  const resolve = await startDelete();
  act(() => state.blur?.());
  await act(async () => resolve());
  expect(state.back).not.toHaveBeenCalled();
});

it("does not navigate after leaving the detail", async () => {
  const resolve = await startDelete();
  await act(async () => root.render(null));
  await act(async () => resolve());
  expect(state.back).not.toHaveBeenCalled();
});

it("does not navigate a different routine after its params change", async () => {
  const resolve = await startDelete();
  state.params = { ...state.params, routineId: "routine-2" };
  await act(async () => root.render(createElement(RoutineDetail)));
  await act(async () => resolve());
  expect(state.back).not.toHaveBeenCalled();
});

it("does not pop the list after Cancel and Back while deletion is pending", async () => {
  const resolve = await startDelete();
  act(() => state.hardwareBack?.());
  expect(container.textContent).toContain("Edit routine");
  await act(async () => root.render(null));
  await act(async () => resolve());
  expect(state.back).not.toHaveBeenCalled();
});

it("still leaves the detail when the store removes the editor before completion", async () => {
  const resolve = await startDelete();
  state.useBotRoutines.mockReturnValue({ routines: [], readSinceShown: true });
  await act(async () => root.render(createElement(RoutineDetail)));
  await act(async () => resolve());
  expect(state.back).toHaveBeenCalledTimes(1);
});
