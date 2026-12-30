// @vitest-environment ctrl-dom

import { MCP_OAUTH_CLIENT_REQUIRED, MOBILE_MCP_OAUTH_CALLBACK_URL } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpApprovalCard } from "./McpApprovalCard";

const { rpc, alert, openURL, urlListeners, appStateListeners } = vi.hoisted(() => ({
  rpc: vi.fn(),
  alert: vi.fn(),
  openURL: vi.fn(),
  urlListeners: new Set<(event: { url: string }) => void>(),
  appStateListeners: new Set<(state: string) => void>(),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../lib/appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("expo-web-browser", () => ({ openAuthSessionAsync: vi.fn() }));
vi.mock("../../lib/api/api", () => ({
  rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async () => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space-1" },
  }),
}));
vi.mock("../../lib/api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../../lib/native/native", () => ({
  native: {},
  useThemedStyles: (create: () => unknown) => create(),
  useMobileTokens: () => ({}),
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: <T,>(styles: T) => styles },
  Alert: { alert },
  Linking: {
    openURL,
    addEventListener: (_event: string, listener: (event: { url: string }) => void) => {
      urlListeners.add(listener);
      return { remove: () => urlListeners.delete(listener) };
    },
  },
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateListeners.add(listener);
      return { remove: () => appStateListeners.delete(listener) };
    },
  },
  Pressable: "div",
  TextInput: ({ onChangeText }: { onChangeText: (text: string) => void }) => (
    <input onChange={(event) => onChangeText(event.target.value)} />
  ),
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../integrations/plugin-icon", () => ({
  PluginIcon: ({ name, logo }: { name: string; logo?: string | null }) => (
    <span data-logo={logo ?? ""}>{name[0]}</span>
  ),
}));
vi.mock("../native/native-action-button", () => ({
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

const card = { botId: "bot-1", threadId: "thread-1", messageId: "message-1" };
const block: ComponentProps<typeof McpApprovalCard>["block"] = {
  kind: "mcp_approval",
  serverId: "server-1",
  name: "Files",
  endpoint: "https://mcp.example.test",
  transport: "streamable_http",
  needsOAuth: false,
  status: "pending",
};
const oauthBlock = { ...block, needsOAuth: true };
const signIn = {
  status: "authorization_required",
  sessionId: "session-1",
  authorizationUrl: "https://auth.example.test/authorize",
};

let root: Root;
let container: HTMLDivElement;
let answer: Deferred<unknown>;
beforeEach(() => {
  vi.resetAllMocks();
  urlListeners.clear();
  appStateListeners.clear();
  openURL.mockResolvedValue(undefined);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
  answer = deferred();
  rpc.mockImplementation(() => answer.promise);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((item) => item.textContent === label);
const render = (props: Partial<ComponentProps<typeof McpApprovalCard>> = {}) =>
  act(async () => root.render(<McpApprovalCard {...card} block={block} {...props} />));

it("approves once on a double tap, holds both buttons, then shows it connected", async () => {
  await render();
  expect([...container.querySelectorAll("button")].map((item) => item.textContent)).toEqual([
    "Not now",
    "Connect",
  ]);
  await act(async () => {
    button("Connect")!.click();
    button("Connect")!.click();
  });
  expect(rpc).toHaveBeenCalledExactlyOnceWith(
    "mcp/assignments/approve",
    { botId: "bot-1", serverId: "server-1", threadId: "thread-1", messageId: "message-1" },
    { requestContext: expect.objectContaining({ apiBase: "http://api.test" }) },
  );
  expect(button("Not now")!.disabled).toBe(true);
  await act(async () => answer.resolve({}));
  expect(container.textContent).toContain("Connected");
});

it("alerts a failed dismissal and offers both buttons again", async () => {
  await render();
  await act(async () => button("Not now")!.click());
  await act(async () => answer.reject(new Error("Offline")));
  expect(alert).toHaveBeenCalledWith("Could not complete action", "Offline");
  expect(button("Connect")!.disabled).toBe(false);
  expect(button("Not now")!.disabled).toBe(false);
});

function holdBrowser() {
  const opened = deferred<void>();
  openURL.mockImplementationOnce(async () => {
    opened.resolve();
  });
  return {
    opened: opened.promise,
    finish: () =>
      act(async () => {
        for (const listener of [...urlListeners]) {
          listener({ url: `${MOBILE_MCP_OAUTH_CALLBACK_URL}?code=example&state=session-1` });
        }
      }),
  };
}

it("opens one sign-in for the tapped card and waits for assignment before showing Connected", async () => {
  const browser = holdBrowser();
  rpc.mockResolvedValueOnce(signIn).mockResolvedValueOnce({ ok: true });
  await render({ block: oauthBlock });
  await act(async () => {
    button("Connect")!.click();
    button("Connect")!.click();
  });
  expect(rpc).toHaveBeenCalledExactlyOnceWith(
    "mcp/oauth/begin",
    { serverId: block.serverId, client: "mobile", expectedEndpoint: block.endpoint, card },
    expect.anything(),
  );
  await browser.opened;
  expect(openURL).toHaveBeenCalledTimes(1);
  expect(button("Not now")!.disabled).toBe(true);
  await browser.finish();
  expect(rpc.mock.calls.map(([path]) => path)).toEqual([
    "mcp/oauth/begin",
    "mcp/oauth/complete",
    "mcp/assignments/approve",
  ]);
  expect(container.textContent).not.toContain("Connected");
  await act(async () => answer.resolve({}));
  expect(container.textContent).toContain("Connected");
});

it("ignores a browser callback after the card was dismissed elsewhere", async () => {
  const browser = holdBrowser();
  rpc.mockResolvedValueOnce(signIn);
  await render({ block: oauthBlock });
  await act(async () => button("Connect")!.click());
  await browser.opened;
  expect(openURL).toHaveBeenCalledTimes(1);
  await render({ block: { ...oauthBlock, status: "dismissed" } });
  await browser.finish();
  expect(rpc.mock.calls.map(([path]) => path)).toEqual(["mcp/oauth/begin"]);
  expect(container.textContent).toContain("Dismissed.");
});

it("keeps a cancelled sign-in retryable and lets the user dismiss without assigning", async () => {
  rpc.mockResolvedValueOnce(signIn);
  openURL.mockImplementationOnce(async () => {
    for (const listener of [...urlListeners]) {
      listener({ url: `${MOBILE_MCP_OAUTH_CALLBACK_URL}?error=access_denied&state=session-1` });
    }
  });
  await render({ block: oauthBlock });
  await act(async () => button("Connect")!.click());
  expect(button("Connect")!.disabled).toBe(false);
  expect(alert).not.toHaveBeenCalled();
  await act(async () => button("Not now")!.click());
  await act(async () => answer.resolve({}));
  expect(rpc.mock.calls.map(([path]) => path)).toEqual([
    "mcp/oauth/begin",
    "mcp/assignments/dismiss",
  ]);
  expect(container.textContent).toContain("Dismissed.");
});

it("does not start sign-in until the card can identify its thread", async () => {
  await render({ block: oauthBlock, threadId: undefined });
  expect(button("Connect")!.disabled).toBe(true);
  await act(async () => button("Connect")!.click());
  expect(rpc).not.toHaveBeenCalled();
  await render({ block: oauthBlock });
  expect(button("Connect")!.disabled).toBe(false);
});

it("sets up the matching server inline before approving the original card", async () => {
  const server = {
    id: block.serverId,
    name: block.name,
    endpoint: block.endpoint,
    transport: block.transport,
    headerKeys: [],
    revision: 3,
  };
  rpc
    .mockRejectedValueOnce(Object.assign(new Error(), { code: MCP_OAUTH_CLIENT_REQUIRED }))
    .mockResolvedValueOnce([server])
    .mockResolvedValueOnce({ ...server, oauthClientId: "demo" })
    .mockResolvedValueOnce({ status: "already_connected" })
    .mockResolvedValueOnce({ ok: true });
  await render({ block: oauthBlock });
  await act(async () => button("Connect")!.click());
  expect(button("Connect")).toBeUndefined();
  const input = container.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "demo");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Save and sign in")!.click());
  expect(rpc.mock.calls.map(([path]) => path)).toEqual([
    "mcp/oauth/begin",
    "mcp/servers/list",
    "mcp/servers/update",
    "mcp/oauth/begin",
    "mcp/assignments/approve",
  ]);
  expect(rpc.mock.calls[2]![1]).not.toHaveProperty("card");
  expect(rpc.mock.calls[3]![1]).toMatchObject({ card, serverId: block.serverId });
  expect(container.textContent).toContain("Connected");
});

it.each([
  { id: block.serverId, endpoint: "https://changed.example.test" },
  { id: block.serverId, endpoint: block.endpoint, manageable: false },
])("keeps setup closed for a changed or read-only server %o", async (server) => {
  rpc
    .mockRejectedValueOnce(Object.assign(new Error(), { code: MCP_OAUTH_CLIENT_REQUIRED }))
    .mockResolvedValueOnce([server]);
  await render({ block: oauthBlock });
  await act(async () => button("Connect")!.click());
  expect(alert).toHaveBeenCalled();
  expect(button("Connect")!.disabled).toBe(false);
  expect(container.querySelector("input")).toBeNull();
});

it("reports a failed sign-in without approving the card", async () => {
  rpc.mockRejectedValueOnce(new Error("Offline"));
  await render({ block: oauthBlock });
  await act(async () => button("Connect")!.click());
  expect(alert).toHaveBeenCalledWith("Could not approve this server", "Offline");
  expect(rpc.mock.calls.map(([path]) => path)).toEqual(["mcp/oauth/begin"]);
  expect(button("Connect")!.disabled).toBe(false);
});

it.each(["already_connected", "authorization_not_requested"])(
  "approves without reopening the browser when the server reports %s",
  async (status) => {
    rpc.mockResolvedValueOnce({ status }).mockResolvedValueOnce({});
    await render({ block: oauthBlock });
    await act(async () => button("Connect")!.click());
    expect(openURL).not.toHaveBeenCalled();
    expect(rpc.mock.calls.map(([path]) => path)).toEqual([
      "mcp/oauth/begin",
      "mcp/assignments/approve",
    ]);
    expect(container.textContent).toContain("Connected");
  },
);
