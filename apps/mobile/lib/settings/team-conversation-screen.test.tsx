// @vitest-environment jsdom

import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TeamConversationSettings from "../../app/(settings)/team-conversation";
import { rpc } from "../api/api";
import { queryClient, rpcQuery } from "../query/query";

const webUrl = "https://app.example.test/app/c/room-1?space=space-1";
const back = vi.fn();
const alert = vi.hoisted(() => vi.fn());
const navigation = vi.hoisted(() => ({ options: {} as Record<string, unknown> }));
const route = vi.hoisted(() => ({ conversationId: "room-1" }));
vi.mock("../api/api", () => ({
  rpc: vi.fn(),
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async (spaceId: string | null = "space-1") => ({
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
const openExternalUrl = vi.hoisted(() => vi.fn());
vi.mock("../platform/open-url", () => ({ openExternalUrl }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("../api/user-error", () => ({
  errorText: (_: unknown, fallback = "Something went wrong. Try again.") => fallback,
}));
vi.mock("../native/native-controls", () => ({ iosAtLeast: () => false }));
vi.mock("expo-router", () => ({
  useNavigation: () => ({
    setOptions: (options: Record<string, unknown>) => Object.assign(navigation.options, options),
  }),
  useLocalSearchParams: () => ({ conversationId: route.conversationId }),
  useRouter: () => ({ back }),
  useFocusEffect: (effect: () => undefined | (() => void)) => useEffect(effect, [effect]),
}));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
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
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({ children, footer }: { children?: ReactNode; footer?: string }) => (
    <section>
      {children}
      {footer}
    </section>
  ),
  SettingsRow: ({
    title,
    value,
    trailing,
    onPress,
  }: {
    title: string;
    value?: string;
    trailing?: ReactNode;
    onPress?: () => void;
  }) => (
    <div data-row>
      {onPress ? (
        <button type="button" onClick={onPress}>
          {title}
        </button>
      ) : value === undefined ? (
        title
      ) : (
        `${title}: ${value}`
      )}
      {trailing}
    </div>
  ),
}));
vi.mock("../../components/ui/menu-picker", () => ({
  MenuPickerMenu: ({
    label,
    choices,
    onChange,
    children,
  }: {
    label: string;
    choices: { key: string; label: string }[];
    onChange: (key: string) => void;
    children?: ReactNode;
  }) => (
    <>
      {children}
      {choices.map((choice) => (
        <button key={choice.key} type="button" onClick={() => onChange(choice.key)}>
          {`${label}: ${choice.label}`}
        </button>
      ))}
    </>
  ),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    ScrollView: View,
    Text: View,
    TextInput: ({
      accessibilityLabel,
      value,
      placeholder,
      onChangeText,
    }: {
      accessibilityLabel?: string;
      value?: string;
      placeholder?: string;
      onChangeText?: (text: string) => void;
    }) => (
      <input
        aria-label={accessibilityLabel}
        placeholder={placeholder}
        value={value ?? ""}
        onChange={(event) => onChangeText?.(event.target.value)}
      />
    ),
    Alert: { alert },
    StyleSheet: { create: (styles: unknown) => styles },
  };
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient.clear();
  vi.mocked(rpc).mockImplementation((async (path: string) => {
    if (path === "bots/list") {
      return [
        {
          id: "bot-1",
          name: "Chief",
          teamChatAmbientEnabled: false,
          teamChatRules: "Answer launch questions.",
        },
        { id: "bot-2", name: "Scout", teamChatAmbientEnabled: true, teamChatRules: null },
      ];
    }
    if (path === "externalConversations/botChoices") return [];
    if (path === "externalConversations/asks") return { title: "#launch", messages: [], webUrl };
    if (path === "spaces/list") {
      return {
        current: {
          externalConversations: [
            {
              id: "room-1",
              botId: "bot-1",
              provider: "slack",
              displayName: "#launch",
              teamChatAmbientEnabled: null,
              teamChatRules: null,
              automatedSenderPolicies: {},
              automatedSenders: [{ id: "B_GITHUB", name: "GitHub" }],
            },
            {
              id: "room-2",
              botId: "bot-1",
              provider: "slack",
              displayName: "#support",
              teamChatAmbientEnabled: null,
              teamChatRules: null,
              automatedSenderPolicies: {},
              automatedSenders: [],
            },
          ],
        },
      };
    }
    return { ok: true };
  }) as never);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  navigation.options = {};
  route.conversationId = "room-1";
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function settle() {
  await act(flush);
}
async function render() {
  await act(async () => root.render(<TeamConversationSettings />));
  await settle();
}
/** The header's Save, tapped `times` in one tick; false when it is disabled. */
async function save(times = 1) {
  const headerRight = navigation.options.headerRight as () => ReactNode;
  const header = container.appendChild(document.createElement("header"));
  const headerRoot = createRoot(header);
  await act(async () => headerRoot.render(headerRight()));
  const button = header.querySelector("button") as HTMLButtonElement;
  const enabled = !button.disabled;
  await act(async () => {
    for (let tap = 0; tap < times; tap += 1) button.click();
  });
  await act(async () => headerRoot.unmount());
  return enabled;
}
it("opens the page that answers the room's requests only while one is waiting", async () => {
  const requests = () =>
    [...container.querySelectorAll("button")].find((button) => button.textContent === "Requests");
  await render();
  expect(requests()).toBeUndefined();

  await act(async () =>
    queryClient.setQueryData(
      rpcQuery("externalConversations/asks", { externalConversationId: "room-1" }).queryKey,
      { title: "#launch", messages: [{ id: "message-1" }], webUrl } as never,
    ),
  );
  await settle();
  await act(async () => requests()?.click());
  expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(webUrl);
});

const pinned = {
  requestContext: {
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space-1" },
  },
};
function holdSave() {
  const answers = vi.mocked(rpc).getMockImplementation()!;
  let finish!: (outcome?: Error) => void;
  vi.mocked(rpc).mockImplementation(((path: string, ...rest: unknown[]) =>
    path === "externalConversations/updatePolicy"
      ? new Promise((resolve, reject) => {
          finish = (outcome) => (outcome ? reject(outcome) : resolve({ ok: true }));
        })
      : (answers as (...args: unknown[]) => unknown)(path, ...rest)) as never);
  return {
    finish: (outcome?: Error) => act(async () => finish(outcome)),
    saves: () =>
      vi.mocked(rpc).mock.calls.filter(([path]) => path === "externalConversations/updatePolicy"),
  };
}

async function click(label: string) {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  );
  if (!found) throw new Error(`Missing ${label}`);
  await act(async () => found.click());
}

function rows() {
  return [...container.querySelectorAll("[data-row]")].map((row) => row.textContent);
}

it("shows the bot's reply mode and rules until the room overrides them, then saves", async () => {
  await render();
  expect(rows()).toContain("Replies to: Mentions only");
  const rules = container.querySelector<HTMLInputElement>(
    'input[aria-label="Instructions for this room"]',
  );
  if (!rules) throw new Error("Missing rules field");
  expect(rules.value).toBe("");
  expect(rules.placeholder).toBe("Answer launch questions.");
  expect(container.textContent).not.toContain("Reset");

  await click("Replies to: Every message");
  expect(rows()).toContain("Replies to: Every message");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      rules,
      "Only release questions.",
    );
    rules.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // Emptying the field follows the bot again, so there is nothing to reset.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(rules, "");
    rules.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container.textContent).not.toContain("Reset");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      rules,
      "Only release questions.",
    );
    rules.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("Reset");
  expect(rules.value).toBe("");
  await click("GitHub: Group updates");
  await save();

  expect(rpc).toHaveBeenCalledWith(
    "externalConversations/updatePolicy",
    {
      externalConversationId: "room-1",
      teamChatAmbientEnabled: true,
      teamChatRules: null,
      automatedSenderPolicies: { B_GITHUB: { name: "GitHub", mode: "rollup", rollupHours: 6 } },
    },
    pinned,
  );
  expect(back).toHaveBeenCalled();
});

it("offers the inherited choice by the bot's name", async () => {
  await render();
  expect(container.textContent).toContain("Replies to: Same as Chief");
  expect(rows()).not.toContain("Bot: Chief");
});

it("answers the room as another of the member's bots", async () => {
  const answers = vi.mocked(rpc).getMockImplementation()!;
  vi.mocked(rpc).mockImplementation(((path: string, ...rest: unknown[]) =>
    path === "externalConversations/botChoices"
      ? Promise.resolve([
          { id: "bot-1", name: "Chief" },
          { id: "bot-2", name: "Scout" },
        ])
      : (answers as (...args: unknown[]) => unknown)(path, ...rest)) as never);
  await render();
  expect(rows()).toContain("Bot: Chief");

  await click("Bot: Scout");
  // Inheriting now follows the chosen bot.
  expect(rows()).toContain("Replies to: Every message");
  await save();
  expect(rpc).toHaveBeenCalledWith(
    "externalConversations/updatePolicy",
    expect.objectContaining({ externalConversationId: "room-1", botId: "bot-2" }),
    pinned,
  );
});

it("saves typed hours while the field still has focus", async () => {
  await render();
  await click("GitHub: Group updates");
  const hours = container.querySelector<HTMLInputElement>(
    'input[aria-label="GitHub rollup hours"]',
  );
  if (!hours) throw new Error("Missing hours field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(hours, "12");
    hours.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await save();
  expect(rpc).toHaveBeenCalledWith(
    "externalConversations/updatePolicy",
    expect.objectContaining({
      automatedSenderPolicies: { B_GITHUB: { name: "GitHub", mode: "rollup", rollupHours: 12 } },
    }),
    pinned,
  );
});

it("offers a retry when the room fails to load, then shows its settings", async () => {
  const load = vi.mocked(rpc).getMockImplementation()!;
  vi.mocked(rpc).mockImplementationOnce((async () => {
    throw new Error("offline");
  }) as never);
  await render();
  expect(container.textContent).not.toContain("Replies to");
  expect(container.textContent).toContain("Something went wrong. Try again.");

  await click("Retry");
  await settle();
  expect(vi.mocked(rpc).getMockImplementation()).toBe(load);
  expect(container.textContent).toContain("Replies to");
  expect(container.textContent).not.toContain("Something went wrong. Try again.");
});

it("reads the room again on a later visit instead of showing the earlier copy", async () => {
  await render();
  expect(rows()).toContain("Replies to: Mentions only");
  await act(async () => root.render(null));
  await settle();

  const answers = vi.mocked(rpc).getMockImplementation() as (path: string) => Promise<unknown>;
  const rooms = (await answers("spaces/list")) as {
    current: { externalConversations: object[] };
  };
  let answer!: Deferred<unknown>;
  vi.mocked(rpc).mockImplementation(((path: string) => {
    if (path !== "spaces/list") return answers(path);
    answer = deferred<unknown>();
    return answer.promise;
  }) as never);
  await render();
  expect(container.textContent).not.toContain("Replies to");
  const [room] = rooms.current.externalConversations;
  await act(async () =>
    answer.resolve({
      current: { externalConversations: [{ ...room, teamChatAmbientEnabled: true }] },
    }),
  );
  await settle();
  expect(rows()).toContain("Replies to: Every message");
});

it("reads the bot again instead of showing the copy another screen just cached", async () => {
  queryClient.setQueryData(rpcQuery("bots/list").queryKey, [
    { id: "bot-1", name: "Chief", teamChatAmbientEnabled: true, teamChatRules: null },
  ] as never);
  await render();
  expect(rows()).toContain("Replies to: Mentions only");
});

it("holds Save while the room saves, and saves once for two taps", async () => {
  await render();
  const held = holdSave();
  expect(await save(2)).toBe(true);
  expect(held.saves()).toHaveLength(1);
  expect(await save()).toBe(false);
  expect(held.saves()).toHaveLength(1);

  await held.finish();
  expect(back).toHaveBeenCalledTimes(1);
  expect(alert).not.toHaveBeenCalled();
  expect(await save()).toBe(false);
});

it("starts another room from what was read for it, not from the last room's edits", async () => {
  await render();
  await click("Replies to: Every message");
  expect(rows()).toContain("Replies to: Every message");

  // The second room waits for its own read: the copy read for the first room is not shown.
  const answers = vi.mocked(rpc).getMockImplementation() as (...args: unknown[]) => unknown;
  const landed = deferred();
  vi.mocked(rpc).mockImplementation((async (...args: unknown[]) => {
    await landed.promise;
    return answers(...args);
  }) as never);
  route.conversationId = "room-2";
  await render();
  expect(rows()).toEqual([]);
  expect(navigation.options.headerRight).toBeUndefined();

  await act(async () => landed.resolve());
  await settle();
  expect(rows()).toContain("Replies to: Mentions only");
  await save();
  expect(rpc).toHaveBeenCalledWith(
    "externalConversations/updatePolicy",
    {
      externalConversationId: "room-2",
      teamChatAmbientEnabled: null,
      teamChatRules: null,
      automatedSenderPolicies: {},
    },
    pinned,
  );
});

it("says so in an alert when the save fails, and lets Save be tapped again", async () => {
  await render();
  const held = holdSave();
  await save();
  await held.finish(new Error("offline"));
  expect(alert.mock.calls).toEqual([["Could not save"]]);
  expect(back).not.toHaveBeenCalled();
  expect(rows()).toContain("Replies to: Mentions only");

  expect(await save()).toBe(true);
  expect(held.saves()).toHaveLength(2);
});

it.each([
  ["succeeds", undefined],
  ["fails", new Error("offline")],
])("does nothing when the save %s after the screen has gone", async (_how, outcome) => {
  await render();
  const held = holdSave();
  await save();
  await act(async () => root.render(null));
  await held.finish(outcome);
  expect(back).not.toHaveBeenCalled();
  expect(alert).not.toHaveBeenCalled();
});
