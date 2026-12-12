// @vitest-environment jsdom

import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { Linking } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MessagingSettings from "../../app/(settings)/messaging";
import { rpc } from "../api/api";
import { queryClient } from "../query/query";

const foreground = vi.hoisted(() => ({ active: true }));
vi.mock("../api/api", () => ({
  rpc: vi.fn(),
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-1",
  subscribeSpaceSelection: () => () => undefined,
  captureApiRequestContext: async () => ({
    apiBase: "https://app.example.test",
    sessionGeneration: session.generation,
    headers: { "x-rakazo-space-id": "space-1" },
  }),
}));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => foreground.active }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
  useThemedStyles: (factory: () => unknown) => factory(),
}));
type MenuAction = {
  id: string;
  title: string;
  attributes?: { disabled?: boolean };
  subactions?: MenuAction[];
};
// The menu's actions show as buttons, those of a submenu flattened in.
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    actions,
    onPressAction,
    children,
  }: {
    actions: MenuAction[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children?: ReactNode;
  }) => (
    <>
      {children}
      {actions
        .flatMap((action) => (action.subactions ? [action, ...action.subactions] : [action]))
        .map((action) => (
          <button
            key={action.id}
            type="button"
            disabled={action.attributes?.disabled}
            onClick={() => onPressAction({ nativeEvent: { event: action.id } })}
          >
            {action.title}
          </button>
        ))}
    </>
  ),
}));
vi.mock("../api/user-error", () => ({
  errorText: (_: unknown, fallback = "Something went wrong. Try again.") => fallback,
}));
const session = vi.hoisted(() => ({ generation: 0 }));
vi.mock("../api/session", () => ({
  currentSessionGeneration: () => session.generation,
  subscribeSessionGeneration: () => () => {},
}));
const push = vi.fn();
let blur: (() => void) | undefined;
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: () => undefined | (() => void)) =>
    useEffect(() => {
      blur = effect() ?? undefined;
      return () => blur?.();
    }, [effect]),
  useRouter: () => ({ push }),
}));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({ label, children }: { label?: string; children?: ReactNode }) => (
    <section aria-label={label}>{children}</section>
  ),
  SettingsRow: ({
    title,
    detail,
    value,
    trailing,
    onPress,
  }: {
    title: string;
    detail?: string;
    value?: string;
    trailing?: ReactNode;
    onPress?: () => void;
  }) => (
    <div data-row={title}>
      {onPress ? (
        <button type="button" onClick={onPress}>
          {title}
        </button>
      ) : (
        title
      )}{" "}
      {detail} {value}
      {trailing}
    </div>
  ),
}));
vi.mock("../../components/ui/menu-picker", () => {
  const Choices = ({
    choices,
    onChange,
  }: {
    choices: { key: string; label: string; disabled?: boolean }[];
    onChange: (key: string) => void;
  }) => (
    <>
      {choices.map((choice) => (
        <button
          key={choice.key}
          type="button"
          disabled={choice.disabled}
          onClick={() => onChange(choice.key)}
        >
          {choice.label}
        </button>
      ))}
    </>
  );
  return { MenuPicker: Choices, MenuPickerMenu: Choices };
});
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Platform: {
      OS: "ios",
      select: <T,>(values: { ios?: T; default?: T }) => values.ios ?? values.default,
    },
    View,
    ScrollView: View,
    Text: View,
    StyleSheet: { create: (styles: unknown) => styles },
    Linking: { openURL: vi.fn() },
  };
});

const responses: Record<string, unknown> = {};
let container: HTMLDivElement;
let root: Root;

// Cache updates reach the screen inside act instead of on a later timer.
notifyManager.setScheduler((callback) => callback());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient.clear();
  foreground.active = true;
  Object.assign(responses, {
    "bots/list": [{ id: "bot-1", name: "Chief" }],
    "spaces/list": {
      current: {
        externalConversations: [{ id: "room-1", provider: "slack", displayName: "#launch" }],
      },
    },
    "messaging/status": {
      enabled: true,
      providers: ["sendblue"],
      addresses: { sendblue: "+15550001111" },
      openSignup: false,
      identities: [
        {
          id: "mi-1",
          provider: "whatsapp",
          address: "+15551230001",
          botId: "bot-2",
          botName: "Lead",
        },
      ],
    },
    "messaging/installations/list": { available: false, installations: [] },
    "messaging/channels/list": [
      {
        id: "cm-invited",
        channelId: "ch-1",
        identityId: "mi-1",
        provider: "sendblue",
        name: "Family",
        status: "invited",
        memberCount: 3,
      },
      {
        id: "cm-joined",
        channelId: "ch-2",
        identityId: "mi-1",
        provider: "sendblue",
        name: "Ops",
        status: "approved",
        memberCount: 5,
      },
    ],
    "messaging/connections/list": [
      {
        id: "ac-in",
        botId: "bot-2",
        peerBotName: "Assistant",
        peerOwnerLabel: "Dana",
        status: "pending",
        incoming: true,
      },
      {
        id: "ac-ok",
        botId: "bot-2",
        peerBotName: "Helper",
        peerOwnerLabel: "Sam",
        status: "approved",
        incoming: false,
      },
    ],
    "messaging/link/start": {
      code: "ABCD-2345",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    },
  });
  vi.mocked(rpc).mockImplementation(
    async (path: string) => (responses[path] ?? { ok: true }) as never,
  );
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function button(row: string, label: string) {
  const found = [...container.querySelectorAll(`[data-row="${row}"] button`)].find(
    (candidate) => candidate.textContent === label,
  );
  if (!found) throw new Error(`Missing ${label} on ${row}`);
  return found as HTMLButtonElement;
}

async function press(row: string, label: string) {
  await act(async () => button(row, label).click());
}

/** The app goes to the background and returns with the screen still open. */
async function comeBack() {
  foreground.active = false;
  await act(async () => root.render(<MessagingSettings />));
  foreground.active = true;
  await act(async () => root.render(<MessagingSettings />));
}

function listCalls() {
  return vi.mocked(rpc).mock.calls.filter(([path]) => path === "messaging/channels/list").length;
}

it("answers requests and manages conversations by their own ids, then refreshes", async () => {
  await act(async () => root.render(<MessagingSettings />));
  const before = listCalls();

  await press("Lead was invited to Family", "Allow");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/channels/respond",
    {
      membershipId: "cm-invited",
      accept: true,
    },
    expect.anything(),
  );
  await press("Lead was invited to Family", "Decline");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/channels/respond",
    {
      membershipId: "cm-invited",
      accept: false,
    },
    expect.anything(),
  );
  await press("Dana's Assistant wants to connect to Lead", "Allow");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/connections/respond",
    {
      connectionId: "ac-in",
      accept: true,
    },
    expect.anything(),
  );
  await press("Dana's Assistant wants to connect to Lead", "Decline");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/connections/respond",
    {
      connectionId: "ac-in",
      accept: false,
    },
    expect.anything(),
  );
  await press("Ops", "Leave");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/channels/leave",
    { membershipId: "cm-joined" },
    expect.anything(),
  );
  await press("Sam's Helper", "Revoke");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/connections/revoke",
    { connectionId: "ac-ok" },
    expect.anything(),
  );

  expect(listCalls()).toBe(before + 6);
});

it("says which line to send a link code to and offers a one-tap deep link", async () => {
  await act(async () => root.render(<MessagingSettings />));
  await press("iMessage", "Connect");
  expect(rpc).toHaveBeenCalledWith("messaging/link/start", { botId: "bot-1" }, expect.anything());
  expect(container.textContent).toContain(
    "Send ABCD-2345 to +15550001111 from iMessage within 10 minutes.",
  );
  const openButton = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Open iMessage",
  );
  if (!openButton) throw new Error("Missing Open iMessage button");
  await act(async () => openButton.click());
  expect(Linking.openURL).toHaveBeenCalledWith("sms:+15550001111?&body=ABCD-2345");

  vi.mocked(Linking.openURL).mockRejectedValueOnce(new Error("No handler"));
  await act(async () => openButton.click());
  expect(container.textContent).toContain("Couldn't open iMessage. Send the code manually.");
});

it("asks which bot a chat app links to when there are several", async () => {
  responses["bots/list"] = [
    { id: "bot-1", name: "Chief" },
    { id: "bot-2", name: "Lead" },
  ];
  responses["messaging/status"] = {
    enabled: true,
    providers: ["sendblue", "teams"],
    identities: [],
  };
  await act(async () => root.render(<MessagingSettings />));
  expect(container.textContent).not.toContain("teams");
  await press("Microsoft Teams", "Lead");
  expect(rpc).toHaveBeenCalledWith("messaging/link/start", { botId: "bot-2" }, expect.anything());
  expect(container.textContent).toContain("Send ABCD-2345 from Microsoft Teams within 10 minutes.");
});

it("opens a team conversation's room settings", async () => {
  await act(async () => root.render(<MessagingSettings />));
  await press("#launch", "#launch");
  expect(push).toHaveBeenCalledWith({
    pathname: "/team-conversation",
    params: { conversationId: "room-1" },
  });
});

it("connects Slack to the user's only bot with workspace authorization", async () => {
  responses["messaging/status"] = { enabled: true, providers: ["slack"], identities: [] };
  responses["messaging/installations/list"] = {
    available: true,
    installations: [],
    bots: [{ id: "bot-1", name: "Chief" }],
  };
  responses["messaging/installations/start"] = { url: "https://slack.example.test/authorize" };
  await act(async () => root.render(<MessagingSettings />));
  expect(container.textContent).not.toContain("Chat with your bot");
  expect(
    [...container.querySelectorAll('[data-row="Slack"] button')].map(
      (button) => button.textContent,
    ),
  ).toEqual(["Connect"]);
  await press("Slack", "Connect");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/installations/start",
    { botId: "bot-1" },
    expect.anything(),
  );
  expect(rpc).not.toHaveBeenCalledWith(
    "messaging/link/start",
    expect.anything(),
    expect.anything(),
  );
  expect(Linking.openURL).toHaveBeenCalledWith("https://slack.example.test/authorize");
});

it("links DMs to the bot that answers in the workspace", async () => {
  responses["messaging/status"] = {
    enabled: true,
    providers: ["slack", "telegram"],
    identities: [
      { id: "mi-other", provider: "telegram", botId: "bot-2", botName: "Team", address: "12345" },
    ],
  };
  responses["messaging/installations/list"] = {
    available: true,
    installations: [
      { id: "install-1", provider: "slack", workspaceName: "Example workspace", botId: "bot-2" },
    ],
  };
  await act(async () => root.render(<MessagingSettings />));
  await press("Slack", "Link DMs");
  expect(rpc).toHaveBeenCalledWith("messaging/link/start", { botId: "bot-2" }, expect.anything());
  expect(container.textContent).toContain("ABCD-2345");
});

it("connects Slack to the bot the user picks", async () => {
  responses["messaging/status"] = { enabled: true, providers: ["slack"], identities: [] };
  responses["messaging/installations/list"] = {
    available: true,
    installations: [],
    bots: [
      { id: "bot-1", name: "Chief" },
      { id: "bot-2", name: "Lead" },
    ],
  };
  responses["messaging/installations/start"] = { url: "https://slack.example.test/authorize" };
  await act(async () => root.render(<MessagingSettings />));
  await press("Slack", "Lead");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/installations/start",
    { botId: "bot-2" },
    expect.anything(),
  );
});

it("moves a connected workspace to another of the user's bots in its space", async () => {
  responses["messaging/status"] = { enabled: true, providers: [], identities: [] };
  responses["messaging/installations/list"] = {
    available: true,
    installations: [
      {
        id: "install-1",
        provider: "slack",
        workspaceName: "Acme",
        botId: "bot-1",
        bots: [
          { id: "bot-1", name: "Chief" },
          { id: "bot-2", name: "Lead" },
        ],
      },
    ],
  };
  await act(async () => root.render(<MessagingSettings />));
  await press("Slack", "Lead");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/installations/setBot",
    { id: "install-1", botId: "bot-2" },
    expect.anything(),
  );
  await press("Slack", "React right away");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/installations/setInstantReceipt",
    { id: "install-1", enabled: true },
    expect.anything(),
  );
});

it("says which app holds a bot that can't be picked", async () => {
  responses["bots/list"] = [
    { id: "bot-1", name: "Chief" },
    { id: "bot-2", name: "Team" },
  ];
  responses["messaging/status"] = {
    enabled: true,
    providers: ["slack", "telegram"],
    identities: [
      { id: "mi-1", provider: "telegram", botId: "bot-1", botName: "Chief", address: "12345" },
    ],
  };
  responses["messaging/installations/list"] = {
    available: true,
    installations: [],
    personalLinkAvailable: true,
  };
  await act(async () => root.render(<MessagingSettings />));
  expect(button("Slack", "Chief, linked to Telegram").disabled).toBe(true);
  await press("Slack", "Team");
  expect(rpc).toHaveBeenCalledWith("messaging/link/start", { botId: "bot-2" }, expect.anything());
});

it("lets a workspace member link DMs without installing the app again", async () => {
  responses["messaging/status"] = { enabled: true, providers: ["slack"], identities: [] };
  responses["messaging/installations/list"] = {
    available: true,
    installations: [],
    personalLinkAvailable: true,
  };
  await act(async () => root.render(<MessagingSettings />));
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Link DMs")!
      .click(),
  );
  expect(rpc).toHaveBeenCalledWith("messaging/link/start", { botId: "bot-1" }, expect.anything());
  expect(rpc).not.toHaveBeenCalledWith(
    "messaging/installations/start",
    expect.anything(),
    expect.anything(),
  );
});

it("keeps a new DM code visible when Slack is already linked in another workspace", async () => {
  responses["bots/list"] = [
    { id: "bot-1", name: "Chief" },
    { id: "bot-2", name: "Lead" },
  ];
  responses["messaging/status"] = {
    enabled: true,
    providers: ["slack"],
    identities: [
      {
        id: "mi-existing",
        provider: "slack",
        botId: "bot-1",
        botName: "Chief",
        address: "T-OTHER:U1",
      },
    ],
  };
  responses["messaging/installations/list"] = {
    available: true,
    installations: [],
    personalLinkAvailable: true,
  };
  await act(async () => root.render(<MessagingSettings />));
  await press("Slack", "Lead");
  expect(rpc).toHaveBeenCalledWith("messaging/link/start", { botId: "bot-2" }, expect.anything());
  expect(container.textContent).toContain("ABCD-2345");
});

it("lets a member choose which bot their DMs link to in a teammate's workspace", async () => {
  responses["bots/list"] = [
    { id: "bot-1", name: "Chief" },
    { id: "bot-2", name: "Lead" },
  ];
  responses["messaging/status"] = { enabled: true, providers: ["slack"], identities: [] };
  responses["messaging/installations/list"] = {
    available: true,
    installations: [],
    personalLinkAvailable: true,
  };
  await act(async () => root.render(<MessagingSettings />));
  await press("Slack", "Lead");
  expect(rpc).toHaveBeenCalledWith("messaging/link/start", { botId: "bot-2" }, expect.anything());
});

it("offers a retry when the first load fails, then lists what it found", async () => {
  vi.mocked(rpc).mockRejectedValueOnce(new Error("offline"));
  await act(async () => root.render(<MessagingSettings />));
  expect(container.textContent).not.toContain("Family");
  expect(container.textContent).toContain("Something went wrong. Try again.");

  await act(async () => {
    [...container.querySelectorAll("button")].find((node) => node.textContent === "Retry")!.click();
  });
  expect(container.textContent).toContain("Family");
  expect(container.textContent).not.toContain("Something went wrong. Try again.");
});

it("clears an old load error once a later load succeeds", async () => {
  vi.mocked(rpc).mockRejectedValueOnce(new Error("offline"));
  await act(async () => root.render(<MessagingSettings />));
  expect(container.textContent).toContain("Something went wrong. Try again.");

  await comeBack();
  expect(container.textContent).toContain("Family");
  expect(container.textContent).not.toContain("Something went wrong. Try again.");
});

it("keeps a failed action's error when a refresh that was pending then succeeds", async () => {
  await act(async () => root.render(<MessagingSettings />));
  const answer = async (path: string) => (responses[path] ?? { ok: true }) as never;
  let finishRefresh!: Deferred;
  vi.mocked(rpc).mockImplementation(async (path: string) => {
    if (path === "messaging/channels/respond") throw new Error("offline");
    if (path === "bots/list") {
      finishRefresh = deferred();
      await finishRefresh.promise;
    }
    return answer(path);
  });
  await comeBack();

  await press("Lead was invited to Family", "Allow");
  expect(container.textContent).toContain("Something went wrong. Try again.");

  await act(async () => finishRefresh.resolve());
  expect(container.textContent).toContain("Something went wrong. Try again.");
});

it("does not issue another code while one request is in flight", async () => {
  const pending = deferred<unknown>();
  responses["messaging/link/start"] = pending.promise;
  await act(async () => root.render(<MessagingSettings />));
  const reads = listCalls();
  const connect = button("iMessage", "Connect");
  await act(async () => {
    connect.click();
    connect.click();
  });
  expect(
    vi.mocked(rpc).mock.calls.filter(([path]) => path === "messaging/link/start"),
  ).toHaveLength(1);
  await act(async () =>
    pending.resolve({ code: "ONE-CODE", expiresAt: new Date(Date.now() + 20_000).toISOString() }),
  );
  expect(container.textContent).toContain("ONE-CODE");
  expect(listCalls()).toBe(reads);
});

it("ignores a code that arrives after leaving settings", async () => {
  const pending = deferred<unknown>();
  responses["messaging/link/start"] = pending.promise;
  await act(async () => root.render(<MessagingSettings />));
  await press("iMessage", "Connect");
  const reads = listCalls();
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () =>
    pending.resolve({
      code: "CLOSED-CODE",
      expiresAt: new Date(Date.now() + 20_000).toISOString(),
    }),
  );
  expect(listCalls()).toBe(reads);
  expect(container.textContent).toBe("");
});

it.each(["resolve", "reject"] as const)(
  "ignores a late %s after blur without unmount",
  async (outcome) => {
    const pending = deferred<unknown>();
    responses["messaging/link/start"] = pending.promise;
    await act(async () => root.render(<MessagingSettings />));
    await press("iMessage", "Connect");
    const reads = listCalls();
    await act(async () => blur?.());
    await act(async () => {
      if (outcome === "resolve")
        pending.resolve({
          code: "BLURRED-CODE",
          expiresAt: new Date(Date.now() + 20_000).toISOString(),
        });
      else pending.reject(new Error("offline"));
    });
    expect(container.textContent).not.toContain("BLURRED-CODE");
    expect(container.textContent).not.toContain("Something went wrong");
    expect(listCalls()).toBe(reads);
  },
);

it("shows a workspace's DM code and clears it on blur", async () => {
  responses["messaging/status"] = {
    enabled: true,
    providers: ["slack", "sendblue"],
    identities: [],
  };
  responses["messaging/installations/list"] = {
    available: true,
    installations: [
      { id: "install-1", provider: "slack", workspaceName: "Workspace", botId: "workspace-bot" },
    ],
  };
  await act(async () => root.render(<MessagingSettings />));
  await press("Slack", "Link DMs");
  expect(container.textContent).toContain("ABCD-2345");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/link/start",
    { botId: "workspace-bot" },
    expect.anything(),
  );
  await act(async () => blur?.());
  expect(container.textContent).not.toContain("ABCD-2345");
});

it("blocks issuance across remounts until the previous request settles", async () => {
  const pending = deferred<unknown>();
  responses["messaging/link/start"] = pending.promise;
  await act(async () => root.render(<MessagingSettings />));
  const connect = () => button("iMessage", "Connect").click();
  await act(async () => connect());
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(<MessagingSettings />));
  await act(async () => connect());
  expect(
    vi.mocked(rpc).mock.calls.filter(([path]) => path === "messaging/link/start"),
  ).toHaveLength(1);
  await act(async () =>
    pending.resolve({
      code: "CLOSED-CODE",
      expiresAt: new Date(Date.now() + 20_000).toISOString(),
    }),
  );
  expect(container.textContent).not.toContain("CLOSED-CODE");
  responses["messaging/link/start"] = {
    code: "NEW-CODE",
    expiresAt: new Date(Date.now() + 20_000).toISOString(),
  };
  await act(async () => connect());
  expect(
    vi.mocked(rpc).mock.calls.filter(([path]) => path === "messaging/link/start"),
  ).toHaveLength(2);
  expect(container.textContent).toContain("NEW-CODE");
});

it("does not block a new session on the previous session's request", async () => {
  const old = deferred<unknown>();
  responses["messaging/link/start"] = old.promise;
  await act(async () => root.render(<MessagingSettings />));
  const connect = () => button("iMessage", "Connect").click();
  await act(async () => connect());
  await act(async () => root.unmount());
  root = createRoot(container);
  session.generation += 1;
  responses["messaging/link/start"] = {
    code: "NEW-SESSION",
    expiresAt: new Date(Date.now() + 20_000).toISOString(),
  };
  await act(async () => root.render(<MessagingSettings />));
  await act(async () => connect());
  expect(container.textContent).toContain("NEW-SESSION");
  await act(async () =>
    old.resolve({ code: "OLD-SESSION", expiresAt: new Date(Date.now() + 20_000).toISOString() }),
  );
  expect(container.textContent).not.toContain("OLD-SESSION");
  expect(container.textContent).toContain("NEW-SESSION");
});

it("answers a request once for a double tap", async () => {
  await act(async () => root.render(<MessagingSettings />));
  const answer = deferred<unknown>();
  responses["messaging/channels/respond"] = answer.promise;
  await act(async () => {
    button("Lead was invited to Family", "Allow").click();
    button("Lead was invited to Family", "Allow").click();
  });
  await act(async () => answer.resolve({ ok: true }));
  expect(
    vi.mocked(rpc).mock.calls.filter(([path]) => path === "messaging/channels/respond"),
  ).toHaveLength(1);
});

it("moves a linked app to another bot with a code instead of unlinking it", async () => {
  responses["bots/list"] = [
    { id: "bot-1", name: "Chief" },
    { id: "bot-2", name: "Lead" },
  ];
  responses["messaging/status"] = {
    enabled: true,
    providers: ["sendblue"],
    identities: [
      { id: "mi-1", provider: "sendblue", botId: "bot-1", botName: "Chief", address: "+1555" },
    ],
  };
  await act(async () => root.render(<MessagingSettings />));
  expect(button("iMessage", "Chief").disabled).toBe(true);
  await press("iMessage", "Lead");
  expect(rpc).toHaveBeenCalledWith("messaging/link/start", { botId: "bot-2" }, expect.anything());
  expect(rpc).not.toHaveBeenCalledWith(
    "messaging/identities/unlink",
    expect.anything(),
    expect.anything(),
  );
  expect(container.textContent).toContain("ABCD-2345");
});

it("unlinks a linked app from its row's menu", async () => {
  responses["messaging/status"] = {
    enabled: true,
    providers: ["sendblue"],
    identities: [
      { id: "mi-1", provider: "sendblue", botId: "bot-1", botName: "Chief", address: "+1555" },
    ],
  };
  await act(async () => root.render(<MessagingSettings />));
  // A single bot leaves nothing to change: Unlink is the menu's one action.
  expect(() => button("iMessage", "Change bot")).toThrow();
  await press("iMessage", "Unlink");
  expect(rpc).toHaveBeenCalledWith(
    "messaging/identities/unlink",
    { identityId: "mi-1" },
    expect.anything(),
  );
});
