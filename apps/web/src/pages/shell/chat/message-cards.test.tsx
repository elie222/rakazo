// @vitest-environment ctrl-dom
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  list: vi.fn(async () => [] as Array<{ id: string; status: string; manageable: boolean }>),
  reconnect: vi.fn(async () => ({ connectionId: "shared-connection", authorizationUrl: null })),
  begin: vi.fn(async () => ({ connectionId: "connection", authorizationUrl: null })),
  complete: vi.fn(async () => ({ status: "connected" })),
  mark: vi.fn(async () => ({ ok: true })),
  oauthBegin: vi.fn(
    async (): Promise<
      | { status: "authorization_required"; sessionId: string; authorizationUrl: string }
      | { status: "already_connected" | "authorization_not_requested" }
    > => ({
      status: "authorization_required",
      sessionId: "session",
      authorizationUrl: "https://identity.example.test/authorize",
    }),
  ),
  mcpConnect: vi.fn(
    async (): Promise<{
      server: Record<string, unknown>;
      setupRequired?: boolean;
      signIn: { status: string };
    }> => ({
      server: { id: "server-1" },
      signIn: { status: "already_connected" },
    }),
  ),
  mcpList: vi.fn(async () => [] as Array<Record<string, unknown>>),
  mcpUpdate: vi.fn(async () => ({ id: "server-1" })),
  capabilitiesInstall: vi.fn(async () => ({ id: "cap-postiz" })),
  approve: vi.fn(async () => ({ ok: true })),
  choose: vi.fn(),
  dismissFocus: vi.fn(),
  billingStatus: vi.fn(
    async (): Promise<Record<string, unknown>> => ({
      state: "trialing",
      canManage: true,
      canEndTrial: true,
      cancelAtPeriodEnd: false,
      byokPriceCents: 2000,
      byokInterval: "month",
    }),
  ),
  endTrial: vi.fn(
    async (): Promise<Record<string, unknown>> => ({
      state: "active",
      canManage: true,
    }),
  ),
}));
vi.mock("../../../lib/query/rpc", () => {
  const rpc = {
    connections: {
      begin: calls.begin,
      complete: calls.complete,
      list: calls.list,
      reconnectOrganization: calls.reconnect,
    },
    onboarding: {
      appConnected: calls.mark,
      choose: calls.choose,
      dismissFocus: calls.dismissFocus,
    },
    capabilities: {
      install: calls.capabilitiesInstall,
    },
    billing: {
      status: calls.billingStatus,
      endTrial: calls.endTrial,
    },
    mcp: {
      oauth: { begin: calls.oauthBegin },
      servers: {
        connect: calls.mcpConnect,
        list: calls.mcpList,
        update: calls.mcpUpdate,
      },
      assignments: { approve: calls.approve },
    },
  };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});

import { connectMcpOauth } from "../../../lib/integrations/mcp-connect";
import { queryClient } from "../../../lib/query/query";
import { AppConnectCard, ChoiceCard, McpApprovalCard } from "./message-cards";

function popupFlow({ focused }: { focused: boolean }) {
  const channels: FakeChannel[] = [];
  class FakeChannel {
    onmessage: ((event: MessageEvent) => void) | null = null;
    close = vi.fn();
    constructor(public name: string) {
      channels.push(this);
    }
  }
  // A popup on a COOP provider page reads as closed to the opener.
  const popup = { closed: true, close: vi.fn() };
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
  return { popup, channels };
}

afterEach(() => {
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("lets the user cancel inline client setup without approving the server", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  calls.oauthBegin.mockRejectedValueOnce(
    Object.assign(new Error(), { code: MCP_OAUTH_CLIENT_REQUIRED }),
  );
  calls.mcpList.mockResolvedValueOnce([{ id: "server", endpoint: "https://example.test/mcp" }]);
  calls.approve.mockClear();
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <McpApprovalCard
            botId="bot"
            threadId="thread"
            messageId="message"
            block={{
              kind: "mcp_approval",
              name: "Example",
              serverId: "server",
              transport: "streamable_http",
              endpoint: "https://example.test/mcp",
              needsOAuth: true,
              status: "pending",
            }}
          />
        </QueryClientProvider>,
      ),
    );
    const button = (label: string) =>
      Array.from(host.querySelectorAll("button")).find((el) => el.textContent === label);
    await act(async () => button("Connect")!.click());
    await vi.waitFor(() => expect(button("Cancel")).toBeDefined());
    expect(button("Connect")).toBeUndefined();
    await act(async () => button("Cancel")!.click());
    expect(button("Connect")).toBeDefined();
    expect(calls.approve).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("approves the bot after OAuth completes while a COOP popup keeps focus", async () => {
  vi.useFakeTimers();
  const { channels } = popupFlow({ focused: false });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <McpApprovalCard
          botId="bot"
          threadId="thread"
          messageId="message"
          block={{
            kind: "mcp_approval",
            name: "Example",
            serverId: "server",
            transport: "streamable_http",
            endpoint: "https://example.test/mcp",
            needsOAuth: true,
            status: "pending",
          }}
        />,
      ),
    );
    const button = (label: string) =>
      Array.from(host.querySelectorAll("button")).find((el) => el.textContent === label);
    expect(Array.from(host.querySelectorAll("button"), (el) => el.textContent)).toEqual([
      "Not now",
      "Connect",
    ]);
    await act(async () => button("Connect")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(calls.oauthBegin).toHaveBeenCalledWith(
      expect.objectContaining({ card: { botId: "bot", threadId: "thread", messageId: "message" } }),
    );
    expect(calls.approve).not.toHaveBeenCalled();
    await act(async () =>
      channels[0]?.onmessage?.({
        data: { type: "mcp-oauth-complete", sessionId: "session" },
      } as MessageEvent),
    );
    expect(calls.approve).toHaveBeenCalledExactlyOnceWith({
      botId: "bot",
      serverId: "server",
      threadId: "thread",
      messageId: "message",
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders the bundled logo for known MCP server endpoints", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <McpApprovalCard
          botId="bot"
          threadId="thread"
          messageId="message"
          block={{
            kind: "mcp_approval",
            name: "Gmail",
            serverId: "server",
            transport: "streamable_http",
            endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
            needsOAuth: true,
            status: "pending",
          }}
        />,
      ),
    );
    const img = host.querySelector("img");
    expect(img?.getAttribute("src")).toMatch(/^data:image\/svg\+xml;base64,/);
  } finally {
    await act(async () => root.unmount());
  }
});

it("closes the sign-in popup when its card is unmounted", async () => {
  const { popup, channels } = popupFlow({ focused: false });
  const controller = new AbortController();
  const flow = connectMcpOauth("server", undefined, undefined, { signal: controller.signal });
  await vi.waitFor(() => expect(window.open).toHaveBeenCalled());
  controller.abort();
  await expect(flow).resolves.toBe("cancelled");
  expect(popup.close).toHaveBeenCalledOnce();
  expect(channels[0]?.close).toHaveBeenCalledOnce();
});

it("cancels once the popup is closed and the app has focus again", async () => {
  vi.useFakeTimers();
  const { channels } = popupFlow({ focused: true });
  const flow = connectMcpOauth("server");
  await vi.advanceTimersByTimeAsync(500);
  expect(window.open).toHaveBeenCalledWith(
    "https://identity.example.test/authorize",
    "rakazo-mcp-oauth:session",
    "popup,width=560,height=720",
  );
  await expect(flow).resolves.toBe("cancelled");
  expect(channels[0]?.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("authorizes a card in a normal chat and marks its thread connected", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <AppConnectCard
          botId="bot"
          threadId="normal-chat"
          block={{
            kind: "app_connect",
            connectorId: "fake",
            provider: "gmail",
            name: "Gmail",
            description: "",
            logo: null,
            status: "pending",
          }}
        />,
      ),
    );
    expect(host.querySelector("button")?.textContent).toBe("Connect");
    await act(async () => host.querySelector("button")?.click());
    expect(calls.mark).toHaveBeenCalledWith({
      botId: "bot",
      threadId: "normal-chat",
      connectorId: "fake",
      provider: "gmail",
    });
    expect(host.textContent).toContain("Connected");
    expect(host.querySelector("button")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("reconnects the organization account named by a chat card", async () => {
  calls.list.mockResolvedValueOnce([
    { id: "shared-connection", status: "error", manageable: true },
  ]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <AppConnectCard
          botId="bot"
          threadId="normal-chat"
          block={{
            kind: "app_connect",
            organizationConnectionId: "shared-connection",
            connectorId: "fixture",
            provider: "mail",
            name: "Mail",
            description: "",
            logo: null,
            status: "pending",
          }}
        />,
      ),
    );
    await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe("Reconnect"));
    await act(async () => host.querySelector("button")?.click());
    expect(calls.reconnect).toHaveBeenCalledWith({ connectionId: "shared-connection" });
    expect(calls.begin).not.toHaveBeenCalled();
    expect(calls.mark).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationConnectionId: "shared-connection",
      }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  ["Gmail", "G"],
  ["🦞 OpenClaw", "🦞"],
  ["𠮷野", "𠮷"],
])("starts a logo-less %s card with a whole first character", async (name, initial) => {
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <AppConnectCard
          botId="bot"
          threadId="normal-chat"
          block={{
            kind: "app_connect",
            connectorId: "fake",
            provider: "custom",
            name,
            description: "",
            logo: null,
            status: "pending",
          }}
        />,
      ),
    );
    expect(host.querySelector("[aria-hidden='true'].grid")?.textContent).toBe(initial);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("lets the user enter a URL for an editable-URL MCP preset card such as T3 Code", async () => {
  calls.mcpConnect.mockClear();
  calls.mark.mockClear();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <AppConnectCard
          botId="bot"
          threadId="normal-chat"
          block={{
            kind: "app_connect",
            connectorId: "mcp_preset",
            provider: "t3code",
            name: "T3 Code",
            description: "Run coding tasks in your T3 Code environment",
            logo: null,
            status: "pending",
          }}
        />,
      ),
    );
    const input = host.querySelector<HTMLInputElement>('input[type="url"]');
    const button = host.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(input).not.toBeNull();
    expect(button?.disabled).toBe(true);
    expect(host.textContent).toContain("Auto");

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, "https://env.t3.example/mcp");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button?.disabled).toBe(false);

    await act(async () => button?.click());
    expect(calls.mcpConnect).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "T3 Code",
        endpoint: "https://env.t3.example/mcp",
        botId: "bot",
      }),
    );
    expect(calls.mark).toHaveBeenCalledWith(
      expect.objectContaining({
        connectorId: "mcp_preset",
        provider: "t3code",
      }),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each([true, false])(
  "restores a named inbox or allows replacement when deleted (exists: %s)",
  async (exists) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    calls.mcpList.mockResolvedValueOnce(exists ? [{ id: "work", name: "Gmail (Work)" }] : []);
    try {
      await act(async () =>
        root.render(
          <AppConnectCard
            botId="bot"
            threadId="chat"
            messageId="saved-card"
            block={{
              kind: "app_connect",
              connectorId: "mcp_preset",
              provider: "gmail",
              name: "Gmail",
              description: "",
              logo: null,
              status: "pending",
              accountParentId: "parent",
              accountServerId: "work",
            }}
          />,
        ),
      );
      await vi.waitFor(() =>
        expect(host.textContent).toContain(exists ? "Gmail (Work)" : "Add account"),
      );
      expect(host.querySelector("button")?.disabled).toBe(!exists);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it.each([true, false])(
  "closes setup on deletion and only offers replacement for a child (child: %s)",
  async (child) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const account = {
      id: "work",
      name: "Gmail (Work)",
      endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      enabled: true,
      oauthRedirectUri: "https://example.test/callback",
    };
    const refresh = deferred<Array<Record<string, unknown>>>();
    calls.mcpList.mockImplementationOnce(() => refresh.promise);
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <AppConnectCard
              botId="bot"
              threadId="chat"
              messageId="work-card"
              block={{
                kind: "app_connect",
                connectorId: "mcp_preset",
                provider: "gmail",
                name: "Gmail",
                description: "",
                logo: null,
                status: "pending",
                accountParentId: child ? "parent" : undefined,
                accountServerId: "work",
              }}
            />
          </QueryClientProvider>,
        ),
      );
      expect(host.textContent).not.toContain("Add account");
      refresh.resolve([account]);
      await vi.waitFor(() => expect(host.textContent).toContain(account.name));
      calls.mcpConnect.mockResolvedValueOnce({
        server: account,
        setupRequired: true,
        signIn: { status: "authorization_not_requested" },
      });
      await act(async () =>
        Array.from(host.querySelectorAll("button"))
          .find((el) => el.textContent === "Edit OAuth client")
          ?.click(),
      );
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="mcp-oauth-client-setup"]')).not.toBeNull(),
      );
      await act(async () => queryClient.invalidateQueries());
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="mcp-oauth-client-setup"]')).toBeNull(),
      );
      if (child) expect(host.textContent).toContain("Add account");
      else {
        expect(host.textContent).not.toContain("Add account");
        calls.mcpConnect.mockRejectedValueOnce(new Error("Account removed"));
        await act(async () => host.querySelector("button")?.click());
        expect(calls.mcpConnect).toHaveBeenLastCalledWith(
          expect.objectContaining({ account: expect.objectContaining({ id: "work" }) }),
        );
      }
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it.each(["Personal", "Gmail (Work)", "new"])(
  "waits for an explicit account choice after retrying the list (%s)",
  async (choice) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    calls.mcpConnect.mockClear();
    calls.mcpList
      .mockRejectedValueOnce(Object.assign(new Error("Access denied"), { status: 403 }))
      .mockResolvedValueOnce([
        { id: "original", name: "Personal", enabled: true, oauthStatus: "connected" },
        {
          id: "second",
          accountOfId: "original",
          name: "Gmail (Work)",
          enabled: true,
          oauthStatus: "connected",
        },
      ]);
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <AppConnectCard
              botId="bot"
              threadId="chat"
              messageId="card"
              block={{
                kind: "app_connect",
                connectorId: "mcp_preset",
                provider: "gmail",
                name: "Gmail",
                description: "",
                logo: null,
                status: "pending",
                accountParentId: "original",
              }}
            />
          </QueryClientProvider>,
        ),
      );
      await vi.waitFor(() => expect(host.textContent).toContain("Retry loading accounts"));
      await act(async () => host.querySelector("button")?.click());
      expect(calls.mcpConnect).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(host.textContent).toContain("Gmail (Work)"));
      const click = (label: string) =>
        act(async () => {
          Array.from(host.querySelectorAll("button"))
            .find((el) => el.textContent === label)!
            .click();
        });
      expect(host.querySelector("input")).toBeNull();
      if (choice !== "new") {
        await click(`Use ${choice}`);
        expect(calls.mcpConnect).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            account: expect.objectContaining({
              id: choice === "Personal" ? "original" : "second",
              addName: undefined,
            }),
          }),
        );
        return;
      }
      await click("Add another account");
      expect(calls.mcpConnect).not.toHaveBeenCalled();
      expect(host.querySelector("input")).not.toBeNull();
      await click("Cancel");
      expect(host.querySelector("input")).toBeNull();
      expect(calls.mcpConnect).not.toHaveBeenCalled();
      await click("Add another account");
      await click("Add account");
      expect(calls.mcpConnect).toHaveBeenCalledWith(
        expect.objectContaining({
          account: expect.objectContaining({ id: "original", addName: null }),
        }),
      );
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  },
);

it("retries sign-in on the new inbox without creating another or authorizing the original", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  calls.mcpList.mockResolvedValueOnce([
    { id: "original", name: "Personal", enabled: true, oauthStatus: "connected" },
  ]);
  calls.mcpConnect.mockClear();
  calls.mcpConnect.mockResolvedValueOnce({
    server: {
      id: "second",
      accountOfId: "original",
      name: "Gmail (Work)",
      endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
    },
    setupRequired: true,
    signIn: { status: "authorization_not_requested" },
  });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <AppConnectCard
            botId="bot"
            threadId="chat"
            messageId="card"
            block={{
              kind: "app_connect",
              connectorId: "mcp_preset",
              provider: "gmail",
              name: "Gmail",
              description: "",
              logo: null,
              status: "pending",
              accountParentId: "original",
            }}
          />
        </QueryClientProvider>,
      ),
    );
    const button = (label: string) =>
      Array.from(host.querySelectorAll("button")).find((el) => el.textContent === label)!;
    await vi.waitFor(() => expect(button("Add another account")).toBeDefined());
    await act(async () => button("Add another account").click());
    expect(button("Add account").disabled).toBe(false);
    const input = host.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        input,
        "Work",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Add account").click());
    await vi.waitFor(() => expect(button("Close")).toBeDefined());
    await act(async () => button("Close").click());
    await act(async () => button("Sign in").click());
    expect(calls.mcpConnect.mock.calls).toEqual([
      [
        expect.objectContaining({
          account: expect.objectContaining({ id: "original", addName: "Work" }),
          card: { botId: "bot", threadId: "chat", messageId: "card", appProvider: "gmail" },
        }),
      ],
      [
        expect.objectContaining({
          account: expect.objectContaining({ id: "second", addName: undefined }),
        }),
      ],
    ]);
    expect(host.textContent).toContain("Connected");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each(["Connect", "Edit OAuth client"])("%s opens OAuth setup", async (action) => {
  calls.mcpConnect.mockClear();
  const setup = {
    setupRequired: true,
    signIn: { status: "authorization_not_requested" },
    server: {
      id: "srv-gmail",
      spaceId: "space-1",
      slug: "gmail",
      name: "Gmail",
      description: null,
      transport: "streamable_http",
      endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
      logo: null,
      command: null,
      hasArgs: false,
      envKeys: [],
      fileKeys: [],
      headerKeys: [],
      installId: null,
      hasSecret: false,
      oauthStatus: "disconnected",
      oauthClientId: null,
      oauthAuthorizationServer: "https://accounts.google.com",
      oauthRedirectUri: "https://rakazo.example.test/settings/mcp/oauth/callback",
      accountOfId: null,
      enabled: true,
      verbatimResults: false,
      revision: 1,
      health: { status: "error", code: "MCP_OAUTH_CLIENT_REQUIRED", message: null, toolCount: 0 },
      availability: { scope: "everywhere", botIds: [] },
      manageable: true,
    },
  };
  if (action === "Edit OAuth client") calls.mcpList.mockResolvedValueOnce([setup.server]);
  calls.mcpConnect.mockResolvedValueOnce(setup);
  calls.oauthBegin.mockResolvedValueOnce({ status: "already_connected" as const });
  calls.mcpUpdate.mockClear();
  calls.mark.mockClear();

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <AppConnectCard
            botId="bot"
            threadId="normal-chat"
            messageId="msg-1"
            block={{
              kind: "app_connect",
              connectorId: "mcp_preset",
              provider: "gmail",
              accountParentId: action === "Connect" ? undefined : "srv-gmail",
              name: "Gmail",
              description: "Search, read, draft, and send email.",
              logo: null,
              status: "pending",
            }}
          />
        </QueryClientProvider>,
      ),
    );

    if (action === "Edit OAuth client") {
      await vi.waitFor(() => expect(host.textContent).toContain("Advanced"));
      expect(host.textContent).not.toContain("Add another account");
    }
    const connectBtn = await vi.waitFor(() => {
      const button = Array.from(host.querySelectorAll("button")).find(
        (el) => el.textContent === action,
      );
      expect(button).toBeDefined();
      return button;
    });
    await act(async () => connectBtn?.click());
    if (action === "Edit OAuth client")
      expect(calls.mcpConnect).toHaveBeenCalledWith(
        expect.objectContaining({
          account: expect.objectContaining({ id: "srv-gmail", editClient: true }),
        }),
      );

    const getForm = () =>
      vi.waitFor(() => {
        const el = host.querySelector<HTMLFormElement>('[data-testid="mcp-oauth-client-setup"]');
        expect(el).not.toBeNull();
        return el!;
      });
    let form = await getForm();
    if (action === "Connect") {
      await act(async () =>
        Array.from(form.querySelectorAll("button"))
          .find((button) => button.textContent === "Cancel")
          ?.click(),
      );
      calls.mcpConnect.mockResolvedValueOnce(setup);
      await act(async () =>
        Array.from(host.querySelectorAll("button"))
          .find((button) => button.textContent === "Edit OAuth client")
          ?.click(),
      );
      expect(calls.mcpConnect).toHaveBeenLastCalledWith(
        expect.objectContaining({
          account: expect.objectContaining({ id: "srv-gmail", editClient: true }),
        }),
      );
      form = await getForm();
    }
    expect(host.textContent).toContain("Create a Google OAuth web client");
    expect(host.textContent).toContain("Create Google OAuth client");

    const inputs = form?.querySelectorAll<HTMLInputElement>("input") ?? [];
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(inputs[1], "client-123.apps.googleusercontent.com");
      inputs[1]?.dispatchEvent(new Event("input", { bubbles: true }));
      setter?.call(inputs[2], "secret-value-1234");
      inputs[2]?.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(submit?.disabled).toBe(false);
    await act(async () => submit?.click());

    expect(calls.oauthBegin).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "bot", serverId: "srv-gmail" }),
    );
    expect(calls.mcpUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "srv-gmail",
        expectedRevision: 1,
        card: { botId: "bot", threadId: "normal-chat", messageId: "msg-1", appProvider: "gmail" },
        config: expect.objectContaining({
          oauthClient: expect.objectContaining({
            clientId: "client-123.apps.googleusercontent.com",
            clientSecret: "secret-value-1234",
          }),
        }),
      }),
    );
    expect(calls.mark).not.toHaveBeenCalled();
    expect(calls.oauthBegin).toHaveBeenCalledWith(
      expect.objectContaining({
        card: { botId: "bot", threadId: "normal-chat", messageId: "msg-1", appProvider: "gmail" },
      }),
    );
    expect(host.textContent).toContain("Connected");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("links OAuth failures in chat to the shared recovery guide without approving the server", async () => {
  calls.oauthBegin.mockRejectedValueOnce(
    Object.assign(new Error("Sign-in configuration mismatch"), {
      code: "MCP_OAUTH_REDIRECT_MISMATCH",
    }),
  );
  const approvalsBefore = calls.approve.mock.calls.length;
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <McpApprovalCard
          botId="bot"
          threadId="thread"
          block={{
            kind: "mcp_approval",
            name: "Example",
            serverId: "server",
            transport: "streamable_http",
            endpoint: "https://example.test/mcp",
            needsOAuth: true,
            status: "pending",
          }}
        />,
      ),
    );
    const button = (label: string) =>
      Array.from(host.querySelectorAll("button")).find((el) => el.textContent === label);
    await act(async () => button("Connect")!.click());
    expect(host.querySelector('[role="alert"] a')?.getAttribute("href")).toBe(
      "https://rakazo.com/docs/troubleshooting/#mcp-oauth-redirect-mismatch",
    );
    expect(calls.approve.mock.calls).toHaveLength(approvalsBefore);
    expect(button("Connect")?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("rejects OAuth callback failures and clears its timers", async () => {
  vi.useFakeTimers();
  const { channels } = popupFlow({ focused: false });
  const flow = connectMcpOauth("server");
  const rejection = expect(flow).rejects.toThrow("Consent denied");
  await vi.advanceTimersByTimeAsync(0);
  channels[0]?.onmessage?.({
    data: { type: "mcp-oauth-failed", sessionId: "other-session", message: "Unrelated" },
  } as MessageEvent);
  expect(channels[0]?.close).not.toHaveBeenCalled();
  channels[0]?.onmessage?.({
    data: { type: "mcp-oauth-failed", sessionId: "session", message: "Consent denied" },
  } as MessageEvent);
  await rejection;
  expect(channels[0]?.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

describe("the onboarding choice card", () => {
  const onBotChanged = vi.fn<() => Promise<void>>();
  async function renderChoice() {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    calls.choose.mockReset();
    calls.dismissFocus.mockReset();
    onBotChanged.mockReset().mockResolvedValue(undefined);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <ChoiceCard
            botId="bot"
            block={{
              kind: "choice",
              question: "Which city?",
              options: [
                { id: "paris", letter: "A", label: "Paris" },
                { id: "rome", letter: "B", label: "Rome" },
              ],
            }}
            onBotChanged={onBotChanged}
          />
        </QueryClientProvider>,
      ),
    );
    const buttons = () => [...host.querySelectorAll("button")];
    return {
      host,
      option: (label: string) => buttons().find((button) => button.textContent?.endsWith(label))!,
      dismiss: () => host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!,
      buttons,
      async cleanup() {
        await act(async () => root.unmount());
        host.remove();
      },
    };
  }

  it("sends one answer, holds every control meanwhile, and stays held once the thread is read again", async () => {
    const card = await renderChoice();
    try {
      const choosing = deferred<{ ok: true }>();
      calls.choose.mockReturnValue(choosing.promise);
      await act(async () => {
        card.option("Paris").click();
        card.option("Rome").click();
      });
      expect(calls.choose.mock.calls).toEqual([[{ botId: "bot", optionId: "paris" }]]);
      expect(card.buttons().every((button) => button.disabled)).toBe(true);
      expect(onBotChanged).not.toHaveBeenCalled();

      await act(async () => choosing.resolve({ ok: true }));
      expect(onBotChanged).toHaveBeenCalledOnce();
      expect(card.buttons().every((button) => button.disabled)).toBe(true);
    } finally {
      await card.cleanup();
    }
  });

  it("says why a choice was not saved and offers the options again", async () => {
    const card = await renderChoice();
    try {
      calls.choose.mockRejectedValue({ code: "INTERNAL_SERVER_ERROR" });
      await act(async () => card.option("Paris").click());
      expect(card.host.textContent).toContain("Could not save this choice");
      expect(card.buttons().every((button) => !button.disabled)).toBe(true);
      expect(onBotChanged).not.toHaveBeenCalled();
    } finally {
      await card.cleanup();
    }
  });

  it("says why it could not be dismissed", async () => {
    const card = await renderChoice();
    try {
      calls.dismissFocus.mockRejectedValue({ code: "INTERNAL_SERVER_ERROR" });
      await act(async () => card.dismiss().click());
      expect(card.host.textContent).toContain("Could not dismiss");
      expect(card.dismiss().disabled).toBe(false);
    } finally {
      await card.cleanup();
    }
  });

  it("goes away once dismissed, whether or not the thread can be read again", async () => {
    const card = await renderChoice();
    try {
      calls.dismissFocus.mockResolvedValue({ ok: true });
      onBotChanged.mockRejectedValue(new Error("offline"));
      await act(async () => card.dismiss().click());
      expect(calls.dismissFocus.mock.calls).toEqual([[{ botId: "bot" }]]);
      expect(onBotChanged).toHaveBeenCalledOnce();
      expect(card.host.textContent).toBe("");
    } finally {
      await card.cleanup();
    }
  });
});

it("collects a Postiz API key in chat for postiz-api and preserves OAuth for hosted postiz", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls.capabilitiesInstall.mockClear();
  calls.mark.mockClear();
  calls.mcpConnect.mockClear();

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <AppConnectCard
            key="postiz-api"
            botId="bot"
            threadId="thread-1"
            messageId="msg-1"
            block={{
              kind: "app_connect",
              connectorId: "mcp_preset",
              provider: "postiz-api",
              name: "Postiz",
              description: "Schedule and publish social media posts",
              logo: null,
              status: "pending",
            }}
          />
        </QueryClientProvider>,
      ),
    );
    const input = host.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    expect(input).not.toBeNull();
    expect(input.type).toBe("password");
    expect(host.querySelector('a[href="https://platform.postiz.com/settings"]')).not.toBeNull();
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(true);

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "synthetic-chat-postiz-key");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());

    expect(calls.capabilitiesInstall).toHaveBeenCalledWith({
      kind: "api",
      name: "Postiz",
      source: "https://api.postiz.com/public/v1",
      credential: "synthetic-chat-postiz-key",
      config: { preset: "postiz-api" },
    });
    expect(calls.mark).toHaveBeenCalledWith({
      botId: "bot",
      threadId: "thread-1",
      messageId: "msg-1",
      connectorId: "mcp_preset",
      provider: "postiz-api",
    });
    expect(calls.mcpConnect).not.toHaveBeenCalled();

    // Hosted Postiz card uses OAuth sign-in with no API key input.
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <AppConnectCard
            key="postiz-hosted"
            botId="bot"
            threadId="thread-2"
            messageId="msg-2"
            block={{
              kind: "app_connect",
              connectorId: "mcp_preset",
              provider: "postiz",
              name: "Postiz",
              description: "Schedule and publish social media posts",
              logo: null,
              status: "pending",
              requestedByUserId: "user-1",
            }}
          />
        </QueryClientProvider>,
      ),
    );
    expect(host.querySelector('input[aria-label="API key"]')).toBeNull();
    const connectBtn = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent === "Connect",
    )!;
    await act(async () => connectBtn.click());
    expect(calls.mcpConnect).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Postiz",
        endpoint: "https://api.postiz.com/mcp-oauth-dynamic",
      }),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("lets a Stripe trial owner start their paid plan from the inline TrialUpgradeCard", async () => {
  const { TrialUpgradeCard } = await import("./trial-upgrade-card");
  const { queryClient } = await import("../../../lib/query/query");
  queryClient.clear();
  calls.billingStatus
    .mockResolvedValueOnce({
      state: "trialing",
      canManage: true,
      canEndTrial: true,
      cancelAtPeriodEnd: false,
      byokPriceCents: 2000,
      byokInterval: "month",
    })
    .mockResolvedValue({
      state: "active",
      canManage: true,
    });
  calls.endTrial.mockResolvedValue({
    state: "active",
    canManage: true,
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <TrialUpgradeCard />
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() =>
      expect(
        Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "Start plan now"),
      ).toBeTruthy(),
    );
    const startBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent === "Start plan now",
    )!;
    await act(async () => startBtn.click());
    const confirmBtn = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent === "Start plan",
    )!;
    expect(confirmBtn).toBeTruthy();
    await act(async () => confirmBtn.click());
    await vi.waitFor(() => expect(calls.endTrial).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(host.textContent).toContain("Plan started"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
