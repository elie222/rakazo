// @vitest-environment jsdom

import { MCP_OAUTH_CLIENT_REQUIRED, MOBILE_MCP_OAUTH_CALLBACK_URL } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { router } from "expo-router";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpApprovalCard } from "./McpApprovalCard";

const { rpc, alert, openAuthSessionAsync } = vi.hoisted(() => ({
  rpc: vi.fn(),
  alert: vi.fn(),
  openAuthSessionAsync: vi.fn(),
}));
vi.mock("expo-web-browser", () => ({ openAuthSessionAsync }));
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
vi.mock("../../lib/native/native", () => ({ native: {}, useMobileTokens: () => ({}) }));
vi.mock("react-native", () => ({
  StyleSheet: { create: <T,>(styles: T) => styles },
  Alert: { alert },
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
  const browser = deferred<{ type: "success"; url: string }>();
  const opened = deferred<void>();
  openAuthSessionAsync.mockImplementationOnce(() => {
    opened.resolve();
    return browser.promise;
  });
  return {
    opened: opened.promise,
    finish: () =>
      act(async () =>
        browser.resolve({
          type: "success",
          url: `${MOBILE_MCP_OAUTH_CALLBACK_URL}?code=example&state=session-1`,
        }),
      ),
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
  expect(openAuthSessionAsync).toHaveBeenCalledTimes(1);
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
  expect(openAuthSessionAsync).toHaveBeenCalledTimes(1);
  await render({ block: { ...oauthBlock, status: "dismissed" } });
  await browser.finish();
  expect(rpc.mock.calls.map(([path]) => path)).toEqual(["mcp/oauth/begin"]);
  expect(container.textContent).toContain("Dismissed.");
});

it("keeps a cancelled sign-in retryable and lets the user dismiss without assigning", async () => {
  rpc.mockResolvedValueOnce(signIn);
  openAuthSessionAsync.mockResolvedValueOnce({ type: "cancel" });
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

it("offers the saved server's settings when sign-in needs an OAuth client", async () => {
  rpc.mockRejectedValueOnce(
    Object.assign(new Error("Registration unavailable"), { code: MCP_OAUTH_CLIENT_REQUIRED }),
  );
  await render({ block: oauthBlock });
  await act(async () => button("Connect")!.click());
  expect(alert).toHaveBeenCalledWith("Could not approve this server", "Needs an OAuth client ID", [
    { text: "Cancel", style: "cancel" },
    { text: "Open settings", onPress: expect.any(Function) },
  ]);
  expect(router.push).not.toHaveBeenCalled();
  alert.mock.calls[0]![2][1].onPress();
  expect(router.push).toHaveBeenCalledWith({
    pathname: "/mcp-server",
    params: { id: oauthBlock.serverId },
  });
  expect(rpc.mock.calls.map(([path]) => path)).toEqual(["mcp/oauth/begin"]);
  expect(button("Connect")!.disabled).toBe(false);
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
    expect(openAuthSessionAsync).not.toHaveBeenCalled();
    expect(rpc.mock.calls.map(([path]) => path)).toEqual([
      "mcp/oauth/begin",
      "mcp/assignments/approve",
    ]);
    expect(container.textContent).toContain("Connected");
  },
);
