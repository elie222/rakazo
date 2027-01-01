// @vitest-environment ctrl-dom

import type { Bot } from "@rakazo/contracts";
import { BOT_COLORS } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import NewBot from "../../app/new-bot";
import type { SaveSend } from "../query/query";
import { queryClient, rpcQuery } from "../query/query";

const {
  rpc,
  router,
  params,
  selected,
  header,
  createInboxBot,
  askForModelBeforeFirstBot,
  announce,
} = vi.hoisted(() => ({
  announce: vi.fn(),
  rpc: vi.fn(),
  selected: { spaceId: "space-1" },
  router: { back: vi.fn(), dismiss: vi.fn(), push: vi.fn() },
  params: { current: {} as { spaceId?: string } },
  header: { cancel: (): void => undefined },
  createInboxBot: vi.fn(),
  askForModelBeforeFirstBot: vi.fn(),
}));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../api/api", () => ({
  rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => selected.spaceId,
  captureApiRequestContext: async (spaceId: string | null = selected.spaceId) => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../inbox/inbox-changes", () => ({ openChatFromInbox: () => false }));
vi.mock("../inbox/create-inbox-bot", () => ({ createInboxBot, askForModelBeforeFirstBot }));
vi.mock("../native/native", () => ({ native: {}, useMobileTokens: () => ({}) }));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useFocusEffect: () => undefined,
  useLocalSearchParams: () => params.current,
  useRouter: () => router,
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
    View,
    ScrollView: View,
    AccessibilityInfo: { announceForAccessibility: announce },
    Text: ({
      children,
      accessibilityRole,
    }: {
      children?: ReactNode;
      accessibilityRole?: string;
    }) => <span role={accessibilityRole}>{children}</span>,
    TextInput: ({
      value,
      onChangeText,
      editable,
    }: {
      value: string;
      onChangeText: (value: string) => void;
      editable?: boolean;
    }) => (
      <input
        value={value}
        disabled={editable === false}
        onChange={(event) => onChangeText(event.target.value)}
      />
    ),
  };
});
vi.mock("../../components/bots/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("../../components/bots/bot-look-picker", () => ({ BotLookPicker: () => null }));
vi.mock("../../components/ui/menu-picker", () => ({
  MenuPicker: ({
    label,
    choices,
    value,
    onChange,
  }: {
    label: string;
    choices: { key: string; label: string }[];
    value: string;
    onChange: (key: string) => void;
  }) => (
    <fieldset aria-label={label} data-value={value}>
      {choices.map((choice) => (
        <button key={choice.key} type="button" onClick={() => onChange(choice.key)}>
          {choice.label}
        </button>
      ))}
    </fieldset>
  ),
}));
vi.mock("../../components/native/sheet-header", () => ({
  cancelHeaderOptions: (_label: string, cancel: () => void) => {
    header.cancel = cancel;
    return {};
  },
}));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" onClick={onPress} disabled={disabled}>
      {label}
    </button>
  ),
}));
// Cache updates reach the screen inside act instead of on a later timer.
notifyManager.setScheduler((callback) => callback());

let root: Root;
let container: HTMLDivElement;
let creating: Deferred<string>;
beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  params.current = {};
  selected.spaceId = "space-1";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
  rpc.mockImplementation(async (path: string) => answer(path));
  askForModelBeforeFirstBot.mockResolvedValue(false);
  creating = deferred<string>();
  createInboxBot.mockImplementation(() => creating.promise);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

// A Space without limits, and the account settings every other read is answered with.
function answer(path: string) {
  return path === "spacePolicy/get"
    ? { model: null, membersCreateBots: true, allowedTools: null, canEdit: false }
    : { botAvatarSet: "organic" };
}

function button(label: string) {
  return [...container.querySelectorAll("button")].find((item) => item.textContent === label);
}
async function start() {
  await act(async () => root.render(<NewBot />));
  await act(async () => {
    const input = container.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Scout");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("offers the account's spaces and creates in the chosen one", async () => {
  rpc.mockImplementation(async (path: string) =>
    path === "spaces/list"
      ? {
          current: { id: "space-1", name: "Home" },
          spaces: [
            { id: "space-1", name: "Home" },
            { id: "space-b", name: "Beta" },
          ],
        }
      : answer(path),
  );
  await start();
  const picker = container.querySelector('[aria-label="Space"]')!;
  const beta = [...picker.querySelectorAll("button")].find((item) => item.textContent === "Beta")!;
  await act(async () => beta.click());
  await act(async () => button("Create")!.click());
  expect(createInboxBot).toHaveBeenCalledOnce();
  expect(createInboxBot.mock.calls[0]?.[0]).toMatchObject({ spaceId: "space-b" });
});

it("does not substitute the active Space when an explicit creation target disappears", async () => {
  params.current = { spaceId: "removed" };
  rpc.mockImplementation(async (path) =>
    path === "spaces/list"
      ? { current: { id: "space-1" }, spaces: [{ id: "space-1", name: "Home" }] }
      : answer(path),
  );
  await start();
  expect(button("Create")?.disabled).toBe(true);
  expect(askForModelBeforeFirstBot).not.toHaveBeenCalled();
});

it("creates once on a double tap, through the save's send, and holds the form meanwhile", async () => {
  params.current = { spaceId: "space-work" };
  rpc.mockImplementation(async (path, _input, options) => {
    if (path !== "spaces/list") return answer(path);
    const id = options.requestContext.headers["x-rakazo-space-id"];
    return { current: { id }, spaces: [{ id, name: "Work" }] };
  });
  await start();
  await act(async () => {
    button("Create")!.click();
    button("Create")!.click();
  });
  expect(createInboxBot).toHaveBeenCalledOnce();
  const [{ input, send, spaceId }] = createInboxBot.mock.calls[0] as [
    { input: { name: string }; send: SaveSend; spaceId?: string },
  ];
  expect(input.name).toBe("Scout");
  expect(spaceId).toBe("space-work");
  expect(button("Creating…")?.disabled).toBe(true);
  expect(container.querySelector("input")!.disabled).toBe(true);
  // The bot's requests go to the Space the screen was opened for.
  rpc.mockClear().mockResolvedValue([]);
  await send("bots/list", undefined);
  expect(rpc).toHaveBeenCalledWith("bots/list", undefined, {
    requestContext: expect.objectContaining({ headers: { "x-rakazo-space-id": "space-work" } }),
  });
  await act(async () => creating.resolve("created"));
  expect(router.back).not.toHaveBeenCalled();
  expect(button("Creating…")?.disabled).toBe(true);
});

it("names the Space it creates in, so the chat and model check use it too", async () => {
  await start();
  expect(askForModelBeforeFirstBot).toHaveBeenCalledWith("space-1", expect.any(Function));
  await act(async () => button("Create")!.click());
  const [{ spaceId }] = createInboxBot.mock.calls[0] as [{ spaceId?: string }];
  expect(spaceId).toBe("space-1");
});

it("keeps sending the new bot's onboarding to its Space after another is selected", async () => {
  await start();
  await act(async () => button("Create")!.click());
  const [{ send }] = createInboxBot.mock.calls[0] as [{ send: SaveSend }];
  selected.spaceId = "space-2";
  rpc.mockClear().mockResolvedValue({});
  await send("onboarding/start", { botId: "bot-1" });
  expect(rpc).toHaveBeenCalledWith(
    "onboarding/start",
    { botId: "bot-1" },
    {
      requestContext: expect.objectContaining({ headers: { "x-rakazo-space-id": "space-1" } }),
    },
  );
});

it("shows the failure and offers Create again", async () => {
  await start();
  await act(async () => button("Create")!.click());
  await act(async () => creating.reject(new Error("Name taken")));
  expect(container.textContent).toContain("Name taken");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Name taken");
  expect(button("Create")?.disabled).toBe(false);
});

it("announces a failed create once, and again when a retry fails too", async () => {
  await start();
  await act(async () => button("Create")!.click());
  expect(announce).not.toHaveBeenCalled();
  await act(async () => creating.reject(new Error("Name taken")));
  expect(announce).toHaveBeenCalledOnce();
  expect(announce).toHaveBeenLastCalledWith("Name taken");
  // A rerender with the same failure does not speak it again.
  await act(async () => root.render(<NewBot />));
  expect(announce).toHaveBeenCalledOnce();
  await act(async () => button("Create")!.click());
  await act(async () => creating.reject(new Error("Name taken")));
  expect(announce).toHaveBeenCalledTimes(2);
  expect(announce).toHaveBeenLastCalledWith("Name taken");
});

it("announces nothing when the create succeeds", async () => {
  await start();
  await act(async () => button("Create")!.click());
  await act(async () => creating.resolve("created"));
  expect(announce).not.toHaveBeenCalled();
});

it.each(["needsModel", "stale"])(
  "closes when there is nothing left to do (%s)",
  async (outcome) => {
    await start();
    await act(async () => button("Create")!.click());
    await act(async () => creating.resolve(outcome));
    expect(router.back).toHaveBeenCalledOnce();
  },
);

it("creates nothing while the opening check asks for a model", async () => {
  askForModelBeforeFirstBot.mockResolvedValue(true);
  await start();
  expect(router.back).toHaveBeenCalledOnce();
  await act(async () => button("Create")?.click());
  expect(createInboxBot).not.toHaveBeenCalled();
});

it("ignores Cancel from the Create tap on, before the screen shows it", async () => {
  await start();
  const cancelAsRendered = header.cancel;
  await act(async () => {
    button("Create")!.click();
    cancelAsRendered();
  });
  expect(createInboxBot).toHaveBeenCalledOnce();
  expect(router.back).not.toHaveBeenCalled();
});

it("lets Cancel close the screen after a create fails once another Space is selected", async () => {
  await start();
  await act(async () => button("Create")!.click());
  selected.spaceId = "space-2";
  await act(async () => root.render(<NewBot />));
  await act(async () => creating.reject(new Error("Name taken")));
  expect(button("Create")?.disabled).toBe(false);
  header.cancel();
  expect(router.back).toHaveBeenCalledOnce();
});

it("starts with a least-used color from the space's cached bots", async () => {
  const unused = BOT_COLORS.at(-1)!;
  queryClient.setQueryData(
    rpcQuery("bots/list", undefined, "space-1").queryKey,
    BOT_COLORS.slice(0, -1).map((color, index) => ({ id: `bot-${index}`, color })) as Bot[],
  );
  await start();
  await act(async () => button("Create")!.click());
  const [{ input }] = createInboxBot.mock.calls[0] as [{ input: { color: string } }];
  expect(input.color).toBe(unused);
});

it("uses the chosen space's bots from spaces/list when switching spaces", async () => {
  const unusedInBeta = BOT_COLORS[0]!;
  rpc.mockImplementation(async (path: string) =>
    path === "spaces/list"
      ? {
          current: { id: "space-1", name: "Home" },
          spaces: [
            { id: "space-1", name: "Home", bots: [{ id: "h-1", color: unusedInBeta }] },
            {
              id: "space-b",
              name: "Beta",
              bots: BOT_COLORS.slice(1).map((color, index) => ({ id: `b-${index}`, color })),
            },
          ],
        }
      : answer(path),
  );
  await start();
  const picker = container.querySelector('[aria-label="Space"]')!;
  const beta = [...picker.querySelectorAll("button")].find((item) => item.textContent === "Beta")!;
  await act(async () => beta.click());
  await act(async () => button("Create")!.click());
  const [{ input, spaceId }] = createInboxBot.mock.calls[0] as [
    { input: { color: string }; spaceId: string },
  ];
  expect(spaceId).toBe("space-b");
  expect(input.color).toBe(unusedInBeta);
});

it("closes when the Space changed during the create", async () => {
  await start();
  await act(async () => button("Create")!.click());
  selected.spaceId = "space-2";
  await act(async () => root.render(<NewBot />));
  await act(async () => creating.resolve("stale"));
  expect(router.back).toHaveBeenCalledOnce();
});

it("keeps a picked destination when a refresh removes it from an untargeted form", async () => {
  const home = { id: "space-1", name: "Home" };
  const beta = { id: "space-b", name: "Beta" };
  const refresh = deferred<{ current: typeof home; spaces: (typeof home)[] }>();
  let refreshing = false;
  rpc.mockImplementation(async (path) => {
    if (path !== "spaces/list") return answer(path);
    return refreshing ? refresh.promise : { current: home, spaces: [home, beta] };
  });
  await start();
  refreshing = true;
  const queryKey = rpcQuery("spaces/list", undefined).queryKey;
  const reading = queryClient.refetchQueries({ queryKey });
  await act(async () => button("Beta")!.click());
  expect(button("Create")?.disabled).toBe(false);
  await act(async () => {
    refresh.resolve({ current: home, spaces: [home] });
    await reading;
  });
  expect(button("Create")?.disabled).toBe(true);
  await act(async () => button("Home")!.click());
  expect(button("Create")?.disabled).toBe(false);
});

it.each([undefined, "space-1"])(
  "requires another choice when a refresh pauses the destination (%s)",
  async (target) => {
    if (target) params.current = { spaceId: target };
    const other = { id: "space-2", name: "Other" };
    let paused = false;
    rpc.mockImplementation(async (path) => {
      if (path !== "spaces/list") return answer(path);
      const home = { id: "space-1", name: "Home", paused };
      return { current: home, spaces: [home, other] };
    });
    await start();
    expect(button("Create")?.disabled).toBe(false);
    paused = true;
    const queryKey = rpcQuery("spaces/list", undefined, target).queryKey;
    await act(async () => queryClient.refetchQueries({ queryKey }));
    expect(button("Create")?.disabled).toBe(true);
    expect(button("Home")).toBeUndefined();
    await act(async () => button("Other")!.click());
    expect(button("Create")?.disabled).toBe(false);
  },
);
