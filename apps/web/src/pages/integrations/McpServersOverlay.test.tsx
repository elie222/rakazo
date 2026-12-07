// @vitest-environment jsdom

import type { McpServer } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { connectMcpOauth } from "../../lib/integrations/mcp-connect";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { McpServersOverlay } from "./McpServersOverlay";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  createForBots: vi.fn(),
  createForOrganization: vi.fn(),
  test: vi.fn(),
  tools: vi.fn(),
  update: vi.fn(),
  agents: vi.fn(),
  addAccount: vi.fn(),
}));
const oauthClientMocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));
const access = vi.hoisted(() => ({ all: vi.fn(), bots: vi.fn() }));
const api = vi.hoisted(() => ({
  mcp: {
    servers: mocks,
    oauthClients: oauthClientMocks,
    assignments: { all: access.all },
    oauth: { disconnect: vi.fn() },
  },
  bots: { list: access.bots },
  me: vi.fn(),
}));
// One space, so no "Available in" choice appears.
vi.mock("../../components/integrations/space-availability", () => ({
  AvailabilityControl: () => null,
  AvailabilityLabel: () => null,
  reachesOtherSpaces: () => false,
  useOwnSpaces: () => [],
}));

const organizations = vi.hoisted(() => ({
  current: {
    organizations: [] as Array<{
      id: string;
      name: string;
      role: string;
      memberCount: number;
      spaceIds?: string[];
    }>,
    activeOrganizationId: null as string | null,
  },
}));
vi.mock("../../lib/spaces/organizations", () => ({
  useOrganizations: () => organizations.current,
}));

vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => null,
}));
vi.mock("../../lib/integrations/mcp-connect", () => ({
  MCP_OAUTH_CHANNEL: "test",
  mcpOAuthRedirectUri: () => "https://app.example.test/mcp/oauth/callback",
  connectMcpOauth: vi.fn(),
}));
vi.mock("../../lib/copy-text", () => ({
  useCopyText: () => [false, vi.fn()] as const,
}));
vi.mock("@rakazo/ui-web", async () => {
  const { cloneElement, createContext, createElement, useContext } = await import("react");
  const container = ({ children }: { children: ReactNode }) => createElement("div", null, children);
  const TabsChange = createContext<(value: string) => void>(() => {});
  return Object.fromEntries([
    ["BotAvatar", () => null],
    ...[
      "AlertDialog",
      "AlertDialogContent",
      "AlertDialogDescription",
      "AlertDialogFooter",
      "AlertDialogHeader",
      "AlertDialogTitle",
      "AlertDialogCancel",
      "Dialog",
      "DialogClose",
      "DialogContent",
      "DialogDescription",
      "DialogHeader",
      "DialogTitle",
      "DropdownMenu",
      "DropdownMenuContent",
      "DropdownMenuSeparator",
      "Field",
      "FieldError",
      "FieldGroup",
      "FieldLabel",
      "FieldTitle",
      "SectionHeading",
      "Spinner",
      "TabsList",
      "Toggle",
    ].map((name) => [name, container]),
    [
      "Button",
      ({
        children,
        onClick,
        disabled,
        "aria-label": label,
      }: {
        children: ReactNode;
        onClick: () => void;
        disabled: boolean;
        "aria-label"?: string;
      }) => createElement("button", { onClick, disabled, "aria-label": label }, children),
    ],
    [
      "Tabs",
      ({
        children,
        onValueChange,
      }: {
        children: ReactNode;
        onValueChange: (value: string) => void;
      }) => createElement(TabsChange.Provider, { value: onValueChange }, children),
    ],
    [
      "TabsTrigger",
      function TabsTrigger({ children, value }: { children: ReactNode; value: string }) {
        const change = useContext(TabsChange);
        return createElement("button", { onClick: () => change(value) }, children);
      },
    ],
    [
      "DropdownMenuTrigger",
      ({ children, render }: { children: ReactNode; render: ReactElement }) =>
        cloneElement(render, {}, children),
    ],
    ...["AlertDialogAction", "DropdownMenuItem"].map((name) => [
      name,
      ({
        children,
        onClick,
        disabled,
      }: {
        children: ReactNode;
        onClick: () => void;
        disabled?: boolean;
      }) => createElement("button", { onClick, disabled }, children),
    ]),
    [
      "DropdownMenuCheckboxItem",
      ({
        children,
        checked,
        onCheckedChange,
      }: {
        children: ReactNode;
        checked: boolean;
        onCheckedChange: (checked: boolean) => void;
      }) =>
        createElement(
          "button",
          { "aria-checked": checked, onClick: () => onCheckedChange(!checked) },
          children,
        ),
    ],
    [
      "Input",
      ({
        id,
        value,
        placeholder,
        onChange,
        "aria-label": label,
      }: {
        id?: string;
        value?: string;
        placeholder?: string;
        onChange?: () => void;
        "aria-label"?: string;
      }) =>
        createElement("input", {
          id,
          value,
          placeholder,
          onChange,
          readOnly: !onChange,
          "aria-label": label,
        }),
    ],
    ["Textarea", () => null],
    [
      "OptionSelect",
      ({
        options,
        onValueChange,
      }: {
        options: Array<{ value: string; label: string }>;
        onValueChange: (value: string) => void;
      }) =>
        createElement(
          "div",
          null,
          options.map((option) =>
            createElement(
              "button",
              { key: option.value, onClick: () => onValueChange(option.value) },
              option.label,
            ),
          ),
        ),
    ],
    [
      "Checkbox",
      ({
        id,
        checked,
        onCheckedChange,
      }: {
        id?: string;
        checked?: boolean;
        onCheckedChange?: (checked: boolean) => void;
      }) =>
        createElement("button", {
          id,
          type: "button",
          "aria-pressed": String(checked === true),
          onClick: () => onCheckedChange?.(!checked),
        }),
    ],
    ["toast", { success: vi.fn(), error: vi.fn() }],
  ]);
});

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  access.all.mockReset().mockResolvedValue([]);
  mocks.agents.mockReset();
  oauthClientMocks.list.mockReset().mockResolvedValue([]);
  oauthClientMocks.create.mockReset();
  oauthClientMocks.update.mockReset();
  oauthClientMocks.remove.mockReset();
  access.bots.mockReset().mockResolvedValue([]);
  organizations.current = { organizations: [], activeOrganizationId: null };
  api.me.mockReset().mockResolvedValue({ spaceId: "space_1" });
});

function overlay(editServerId?: string, stdioEnabled = true) {
  return (
    <QueryClientProvider client={client}>
      <McpServersOverlay
        editServerId={editServerId}
        stdioEnabled={stdioEnabled}
        onClose={() => {}}
      />
    </QueryClientProvider>
  );
}

function server(id: string, status = "unknown") {
  return {
    id,
    name: id,
    transport: "stdio",
    oauthStatus: "none",
    health: { status },
    enabled: true,
  } as McpServer;
}

function oauthServer(id: string) {
  return {
    id,
    name: id,
    spaceId: "space_1",
    transport: "streamable_http",
    endpoint: "https://provider.example.com/mcp",
    oauthStatus: "connected",
    health: { status: "ok" },
    enabled: true,
    headerKeys: [],
  } as unknown as McpServer;
}

it("disconnecting also empties the server's own sign-in browser", async () => {
  const clear = vi.fn().mockResolvedValue(undefined);
  window.rakazoDesktop = {
    platform: "darwin",
    mcpBrowser: { clear, onOAuthCallback: () => () => {} },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  mocks.list.mockReset().mockResolvedValue([oauthServer("Mobbin")]);
  api.mcp.oauth.disconnect.mockReset().mockResolvedValue({ ok: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(host.textContent).toContain("Disconnect"));
    const item = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent === "Disconnect",
    );
    await act(async () => item?.click());
    await vi.waitFor(() => expect(clear).toHaveBeenCalledWith("Mobbin"));
    expect(api.mcp.oauth.disconnect).toHaveBeenCalledWith({ serverId: "Mobbin" });
  } finally {
    await act(async () => root.unmount());
    delete window.rakazoDesktop;
  }
});

it("offers stdio only where the deployment runs it, and still shows existing stdio servers", async () => {
  mocks.list
    .mockReset()
    .mockResolvedValue([
      { ...server("files"), hasArgs: false, envKeys: [], fileKeys: [], headerKeys: [] },
    ]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay(undefined, false)));
    await vi.waitFor(() => expect(host.textContent).toContain("files"));
    expect(host.textContent).not.toContain("STDIO");

    // Editing an existing stdio server keeps its tab until the edit ends.
    await act(async () => root.render(overlay("files", false)));
    await vi.waitFor(() => expect(host.textContent).toContain("STDIO"));
    const button = (label: string) =>
      Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
    const back = () => host.querySelector<HTMLButtonElement>('button[aria-label="Back"]');
    await act(async () => back()?.click());
    expect(host.textContent).not.toContain("STDIO");

    await act(async () => root.render(overlay()));
    await act(async () => button("Add server")?.click());
    expect(host.textContent).toContain("STDIO");
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps each concurrent connection test busy until its own request finishes", async () => {
  const servers = ["one", "two"].map(
    (id) =>
      ({
        id,
        name: id,
        transport: "stdio",
        oauthStatus: "none",
        health: { status: "unknown" },
        enabled: true,
      }) as McpServer,
  );
  mocks.list.mockResolvedValue(servers);
  const finish = new Map<string, (server: McpServer) => void>();
  mocks.test.mockImplementation(
    ({ id }: { id: string }) => new Promise((resolve) => finish.set(id, resolve)),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(host.textContent).toContain("Test connection"));
    const buttons = Array.from(host.querySelectorAll("button")).filter((button) =>
      button.textContent?.includes("Test connection"),
    );
    expect(buttons).toHaveLength(2);
    await act(async () => {
      buttons[0]?.click();
      buttons[1]?.click();
    });
    expect(buttons.every((button) => button.disabled)).toBe(true);
    await act(async () => finish.get("two")?.(servers[1] as McpServer));
    expect(buttons[0]?.disabled).toBe(true);
    expect(buttons[1]?.disabled).toBe(false);
    await act(async () => finish.get("one")?.(servers[0] as McpServer));
    expect(buttons.every((button) => !button.disabled)).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  [403, 2],
  [404, 2],
  [503, 5],
])("after a %i install poll, list requests total %i", async (status, requests) => {
  vi.useFakeTimers();
  const installing = {
    id: "one",
    name: "one",
    transport: "stdio",
    oauthStatus: "none",
    health: { status: "installing" },
    enabled: true,
  } as McpServer;
  mocks.list
    .mockReset()
    .mockResolvedValueOnce([installing])
    .mockRejectedValueOnce(Object.assign(new Error("Refused"), { status }))
    .mockResolvedValue([installing]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay()));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(mocks.list).toHaveBeenCalledTimes(requests);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});

it("opens a server's form and saves it in place, sending blank values to keep what is stored", async () => {
  const server = {
    id: "srv_1",
    slug: "docs",
    name: "docs",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.example.test/mcp",
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: ["Authorization", "X-Team"],
    oauthStatus: "none",
    oauthClientId: null,
    hasSecret: false,
    health: { status: "unknown" },
    enabled: true,
  } as unknown as McpServer;
  mocks.list.mockReset().mockResolvedValue([server]);
  mocks.update.mockReset().mockResolvedValue(server);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay("srv_1")));
    const save = await vi.waitFor(() => {
      const button = Array.from(host.querySelectorAll("button")).find(
        (item) => item.textContent === "Save",
      );
      expect(button).toBeDefined();
      return button;
    });
    await act(async () => save?.click());
    expect(mocks.update).toHaveBeenCalledWith({
      id: "srv_1",
      config: expect.objectContaining({
        slug: "docs",
        transport: "streamable_http",
        endpoint: "https://mcp.example.test/mcp",
        headers: { Authorization: "", "X-Team": "" },
      }),
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("saves a server that must keep tool results whole", async () => {
  const server = {
    id: "srv_1",
    slug: "docs",
    name: "docs",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.example.test/mcp",
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    oauthStatus: "none",
    oauthClientId: null,
    hasSecret: false,
    health: { status: "unknown" },
    enabled: true,
  } as unknown as McpServer;
  mocks.list.mockReset().mockResolvedValue([server]);
  mocks.update.mockReset().mockResolvedValue(server);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay("srv_1")));
    await vi.waitFor(() =>
      expect(host.querySelector<HTMLInputElement>("#mcp-name")?.value).toBe("docs"),
    );
    const box = host.querySelector<HTMLButtonElement>("#mcp-verbatim-results");
    expect(box?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => box?.click());
    await vi.waitFor(() =>
      expect(host.querySelector("#mcp-verbatim-results")?.getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    const save = Array.from(host.querySelectorAll("button")).find(
      (item) => item.textContent === "Save",
    );
    await act(async () => save?.click());
    expect(mocks.update).toHaveBeenCalledWith({
      id: "srv_1",
      config: expect.objectContaining({ verbatimResults: true }),
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("points a server that cannot register a client at the client ID fields", async () => {
  const remote = {
    id: "srv_1",
    slug: "docs",
    name: "docs",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.example.test/mcp",
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    oauthStatus: "none",
    oauthClientId: null,
    hasSecret: false,
    health: { status: "unknown" },
    enabled: true,
  } as unknown as McpServer;
  const needsClient = {
    ...remote,
    health: { status: "error", code: MCP_OAUTH_CLIENT_REQUIRED },
  } as unknown as McpServer;
  mocks.list.mockReset().mockResolvedValueOnce([remote]).mockResolvedValue([needsClient]);
  vi.mocked(connectMcpOauth).mockRejectedValueOnce(
    Object.assign(new Error("Incompatible auth server"), { code: MCP_OAUTH_CLIENT_REQUIRED }),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  const advancedOpen = () =>
    host.querySelector('[data-slot="disclosure"]')?.hasAttribute("data-open") ?? false;
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(button("Connect OAuth")).toBeDefined());
    expect(advancedOpen()).toBe(false);

    await act(async () => button("Connect OAuth")?.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Needs an OAuth client ID");
    expect(button("Save")).toBeDefined();
    expect(advancedOpen()).toBe(true);

    await act(async () =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Back"]')?.click(),
    );
    // The server now says why, and a sign-in that cannot work is no longer offered.
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="mcp-health"]')?.textContent).toContain(
        "Needs an OAuth client ID",
      ),
    );
    expect(button("Connect OAuth")).toBeUndefined();
    await act(async () => button("Edit")?.click());
    expect(advancedOpen()).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

it("never shows stored stdio arguments and sends none back when they were not edited", async () => {
  const server = {
    id: "srv_2",
    slug: "files",
    name: "files",
    description: "",
    transport: "stdio",
    endpoint: null,
    command: "npx",
    hasArgs: true,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    oauthStatus: "none",
    oauthClientId: null,
    hasSecret: false,
    health: { status: "unknown" },
    enabled: true,
  } as unknown as McpServer;
  mocks.list.mockReset().mockResolvedValue([server]);
  mocks.update.mockReset().mockResolvedValue(server);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay("srv_2")));
    const save = await vi.waitFor(() => {
      const button = Array.from(host.querySelectorAll("button")).find(
        (item) => item.textContent === "Save",
      );
      expect(button).toBeDefined();
      return button;
    });
    const args = host.querySelector<HTMLInputElement>("#mcp-args");
    expect(args?.value).toBe("");
    expect(args?.placeholder).toBe("Stored encrypted");
    await act(async () => save?.click());
    expect(mocks.update).toHaveBeenCalledWith({
      id: "srv_2",
      config: expect.objectContaining({ args: [] }),
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps a stored OAuth client it shows when the edit leaves it alone", async () => {
  const server = {
    id: "srv_3",
    slug: "mail",
    name: "mail",
    description: "",
    transport: "stdio",
    endpoint: null,
    command: "npx",
    hasArgs: false,
    envKeys: ["TOKEN"],
    fileKeys: [],
    headerKeys: [],
    oauthStatus: "connected",
    oauthClientId: "client-placeholder",
    oauthAuthorizationServer: "https://issuer.example.test/",
    hasSecret: true,
    health: { status: "unknown" },
    enabled: true,
  } as unknown as McpServer;
  mocks.list.mockReset().mockResolvedValue([server]);
  mocks.update.mockReset().mockResolvedValue(server);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay("srv_3")));
    const advanced = await vi.waitFor(() => {
      const button = Array.from(host.querySelectorAll("button")).find(
        (item) => item.textContent === "Advanced",
      );
      expect(button).toBeDefined();
      return button;
    });
    await act(async () => advanced?.click());
    expect(host.querySelector<HTMLInputElement>("#mcp-oauth-client-id")?.value).toBe(
      "client-placeholder",
    );
    const save = Array.from(host.querySelectorAll("button")).find(
      (item) => item.textContent === "Save",
    );
    await act(async () => save?.click());
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update.mock.calls[0]?.[0].config.oauthClient).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("asks for a stdio client's authorization server instead of sending it blank", async () => {
  const server = {
    id: "srv_4",
    slug: "mail",
    name: "mail",
    description: "",
    transport: "stdio",
    endpoint: null,
    command: "npx",
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    oauthStatus: "connected",
    oauthClientId: "client-placeholder",
    oauthAuthorizationServer: "https://issuer.example.test/",
    hasSecret: true,
    health: { status: "unknown" },
    enabled: true,
  } as unknown as McpServer;
  mocks.list.mockReset().mockResolvedValue([server]);
  mocks.update.mockReset().mockResolvedValue(server);
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  try {
    await act(async () => root.render(overlay("srv_4")));
    await vi.waitFor(() => expect(button("Advanced")).toBeDefined());
    await act(async () => button("Advanced")?.click());
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>("#mcp-oauth-authorization-server")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save")?.click());
    expect(mocks.update).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Add the OAuth client's authorization server.");
  } finally {
    await act(async () => root.unmount());
  }
});

it("reopens with cached servers and refreshes them in the background", async () => {
  mocks.list.mockReset().mockResolvedValue([server("cached")]);
  const host = document.createElement("div");
  const first = createRoot(host);
  await act(async () => first.render(overlay()));
  await vi.waitFor(() => expect(host.textContent).toContain("cached"));
  await act(async () => first.unmount());
  await client.invalidateQueries();

  const finish = deferred<McpServer[]>();
  mocks.list.mockImplementationOnce(() => finish.promise);
  const second = createRoot(host);
  try {
    await act(async () => second.render(overlay()));
    // Painted from the cache while the refresh is still out.
    expect(host.textContent).toContain("cached");
    expect(mocks.list).toHaveBeenCalledTimes(2);
    await act(async () => finish.resolve([server("cached"), server("added")]));
    await vi.waitFor(() => expect(host.textContent).toContain("added"));
  } finally {
    await act(async () => second.unmount());
  }
});

it("keeps a test result when an older list read lands after it", async () => {
  mocks.list.mockReset().mockResolvedValue([server("one")]);
  const host = document.createElement("div");
  const first = createRoot(host);
  await act(async () => first.render(overlay()));
  await act(async () => first.unmount());
  await client.invalidateQueries();

  const finishRead = deferred<McpServer[]>();
  mocks.list.mockImplementationOnce(() => finishRead.promise);
  mocks.test.mockReset().mockResolvedValue(server("one", "ok"));
  const second = createRoot(host);
  try {
    await act(async () => second.render(overlay()));
    const testButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Test connection"),
    );
    await act(async () => testButton?.click());
    // The read started before the test and must not bring back its older health.
    await act(async () => finishRead.resolve([server("one")]));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    const cached = client
      .getQueryCache()
      .findAll({ predicate: (query) => JSON.stringify(query.queryKey).includes('"servers"') })
      .map((query) => query.state.data as McpServer[] | undefined);
    expect(cached[0]?.[0]?.health.status).toBe("ok");
  } finally {
    await act(async () => second.unmount());
  }
});

it.each([
  ["still loading", () => new Promise(() => undefined)],
  ["failed", () => Promise.reject(new Error("offline"))],
])("keeps agent access unchangeable while assignments are %s", async (state, read) => {
  mocks.list.mockReset().mockResolvedValue([server("docs")]);
  access.bots.mockResolvedValue([{ id: "bot_1", name: "Ada" }]);
  access.all.mockImplementation(read);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay()));
    const trigger = () =>
      Array.from(host.querySelectorAll("button")).find((item) => item.textContent === "No bots");
    await vi.waitFor(() => expect(trigger()?.disabled).toBe(true));
    for (const item of host.querySelectorAll("button[aria-checked]"))
      await act(async () => (item as HTMLButtonElement).click());
    expect(mocks.agents).not.toHaveBeenCalled();
    if (state === "failed") {
      await vi.waitFor(() => expect(host.textContent).toContain("Could not load MCP servers"));
    }
  } finally {
    await act(async () => root.unmount());
  }
});

it("waits for one bot access change before taking the next", async () => {
  // Each change sends the whole list, so a second one built on the old list would undo the first.
  mocks.list.mockReset().mockResolvedValue([server("docs")]);
  mocks.agents.mockReturnValue(deferred().promise);
  access.bots.mockResolvedValue([
    { id: "bot_1", name: "Ada", color: "#F97316" },
    { id: "bot_2", name: "Grace", color: "#6366F1" },
  ]);
  access.all.mockResolvedValue(
    ["bot_1", "bot_2"].map((botId) => ({
      botId,
      serverId: "docs",
      allowAllTools: true,
      allowedTools: [],
    })),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay()));
    const option = (name: string) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button[aria-checked]")).find(
        (item) => item.textContent === name,
      );
    await vi.waitFor(() => expect(option("Ada")?.getAttribute("aria-checked")).toBe("true"));
    await act(async () => option("Ada")!.click());
    await act(async () => option("Grace")!.click());
    expect(mocks.agents.mock.calls).toEqual([[{ id: "docs", allBots: false, botIds: ["bot_2"] }]]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("says that a bot access change failed and takes another", async () => {
  mocks.list.mockReset().mockResolvedValue([{ ...server("docs"), allBots: true }]);
  mocks.agents.mockRejectedValue(new Error("offline"));
  access.bots.mockResolvedValue([
    { id: "bot_1", name: "Ada", color: "#F97316" },
    { id: "bot_2", name: "Grace", color: "#6366F1" },
  ]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay()));
    const option = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button[aria-checked]")).find(
        (item) => item.textContent === "Ada",
      );
    await vi.waitFor(() => expect(option()?.disabled).toBe(false));
    await act(async () => option()!.click());
    await vi.waitFor(() => expect(host.textContent).toContain("offline"));
    await act(async () => option()!.click());
    expect(mocks.agents).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
  }
});

it("narrows a server shared with every agent to the ones left selected", async () => {
  const shared = { ...server("docs"), allBots: true };
  mocks.list.mockReset().mockResolvedValue([shared]);
  mocks.agents.mockResolvedValue({ server: { ...shared, allBots: false }, assignments: [] });
  access.bots.mockResolvedValue([
    { id: "bot_1", name: "Ada", color: "#F97316" },
    { id: "bot_2", name: "Grace", color: "#6366F1" },
  ]);
  access.all.mockResolvedValue([
    { botId: "bot_1", serverId: "other", allowAllTools: true, allowedTools: [] },
  ]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay()));
    const option = (name: string) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button[aria-checked]")).find(
        (item) => item.textContent === name,
      );
    const trigger = () =>
      Array.from(host.querySelectorAll("button")).find(
        (item) => !item.hasAttribute("aria-checked") && item.textContent === "All bots",
      );
    await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
    expect(option("Grace")?.getAttribute("aria-checked")).toBe("true");
    mocks.list.mockResolvedValue([{ ...shared, allBots: false }]);
    await act(async () => option("Ada")!.click());
    expect(mocks.agents).toHaveBeenCalledWith({ id: "docs", allBots: false, botIds: ["bot_2"] });
    await vi.waitFor(() => expect(option("All bots")?.getAttribute("aria-checked")).toBe("false"));
    await act(async () => option("All bots")!.click());
    expect(mocks.agents).toHaveBeenLastCalledWith({ id: "docs", allBots: true, botIds: [] });
  } finally {
    await act(async () => root.unmount());
  }
});

it("says when reopening could not refresh, while still showing the cached servers", async () => {
  mocks.list.mockReset().mockResolvedValue([server("cached")]);
  const host = document.createElement("div");
  const first = createRoot(host);
  await act(async () => first.render(overlay()));
  await vi.waitFor(() => expect(host.textContent).toContain("cached"));
  await act(async () => first.unmount());
  await client.invalidateQueries();

  mocks.list.mockRejectedValue(new Error("offline"));
  const second = createRoot(host);
  try {
    await act(async () => second.render(overlay()));
    await vi.waitFor(() => expect(host.textContent).toContain("Could not load MCP servers"));
    expect(host.textContent).toContain("cached");
  } finally {
    await act(async () => second.unmount());
  }
});

it("keeps the first server's form open until saving it has finished", async () => {
  const created = {
    ...server("docs"),
    transport: "streamable_http",
    endpoint: "https://mcp.example.test/mcp",
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
  } as McpServer;
  mocks.list.mockReset().mockResolvedValueOnce([]).mockResolvedValue([created]);
  mocks.create.mockReset().mockResolvedValue(created);
  mocks.test.mockReset().mockResolvedValue(created);
  let releaseBots = () => {};
  access.bots
    .mockResolvedValueOnce([])
    .mockImplementationOnce(() => new Promise((resolve) => (releaseBots = () => resolve([]))));
  const host = document.createElement("div");
  const root = createRoot(host);
  const type = (selector: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const addServer = () =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === "Add server");
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(host.querySelector("#mcp-name")).not.toBeNull());
    await act(async () => {
      type("#mcp-name", "docs");
      type("#mcp-endpoint", "https://mcp.example.test/mcp");
    });
    await act(async () => addServer()?.click());
    const listed = () =>
      client
        .getQueryCache()
        .getAll()
        .some((query) => (query.state.data as McpServer[] | undefined)?.[0]?.id === "docs");
    await vi.waitFor(() => expect(listed()).toBe(true));
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    // The list arrives before the rest of the refresh; the form must not give way to it yet,
    // or an "Add server" click there is undone when the save finishes.
    expect(host.querySelector("#mcp-name")).not.toBeNull();

    await act(async () => releaseBots());
    await vi.waitFor(() => expect(host.querySelector("#mcp-name")).toBeNull());
    await act(async () => addServer()?.click());
    await act(async () => {});
    expect(host.querySelector<HTMLInputElement>("#mcp-name")?.value).toBe("");
  } finally {
    await act(async () => root.unmount());
  }
});

it("links callback mismatches in MCP settings to the shared recovery guide", async () => {
  mocks.list.mockReset().mockResolvedValue([
    {
      ...server("remote"),
      transport: "streamable_http",
      endpoint: "https://mcp.example.test/mcp",
    },
  ]);
  vi.mocked(connectMcpOauth).mockRejectedValueOnce(
    Object.assign(new Error("Sign-in configuration mismatch"), {
      code: "MCP_OAUTH_REDIRECT_MISMATCH",
    }),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  const connectButton = () =>
    Array.from(host.querySelectorAll("button")).find(
      (item) => item.textContent === "Connect OAuth",
    );
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(connectButton()).toBeDefined());
    await act(async () => connectButton()?.click());
    expect(host.querySelector('[role="alert"] a')?.getAttribute("href")).toBe(
      "https://rakazo.com/docs/troubleshooting/#mcp-oauth-redirect-mismatch",
    );
    expect(connectButton()?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps Save off while a stored header is renamed without a new value", async () => {
  const server = {
    id: "srv_1",
    slug: "docs",
    name: "docs",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.example.test/mcp",
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: ["X-Api-Key"],
    oauthStatus: "none",
    oauthClientId: null,
    hasSecret: false,
    health: { status: "unknown" },
    enabled: true,
  } as unknown as McpServer;
  mocks.list.mockReset().mockResolvedValue([server]);
  const host = document.createElement("div");
  const root = createRoot(host);
  const type = (label: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const saveButton = () =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === "Save");
  try {
    await act(async () => root.render(overlay("srv_1")));
    const advanced = await vi.waitFor(() => {
      const button = Array.from(host.querySelectorAll("button")).find(
        (item) => item.textContent === "Advanced",
      );
      expect(button).toBeDefined();
      return button;
    });
    await act(async () => advanced?.click());
    await vi.waitFor(() =>
      expect(host.querySelector('input[aria-label="Header name"]')).not.toBeNull(),
    );
    await act(async () => type("Header name", "X-Key"));
    expect(saveButton()?.disabled).toBe(true);
    await act(async () => type("Header value", "new"));
    expect(saveButton()?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("adds a server for chosen bots in one call that an older API refuses", async () => {
  const created = { ...server("docs"), allBots: false } as McpServer;
  mocks.list.mockReset().mockResolvedValue([]);
  mocks.list.mockResolvedValueOnce([]).mockResolvedValue([created]);
  mocks.create.mockReset();
  mocks.createForBots.mockReset().mockResolvedValue(created);
  mocks.agents.mockReset();
  mocks.test.mockReset().mockResolvedValue(created);
  access.bots.mockResolvedValue([
    { id: "bot_1", name: "Ada", color: "#F97316" },
    { id: "bot_2", name: "Grace", color: "#6366F1" },
  ]);
  access.all.mockResolvedValue([]);
  const host = document.createElement("div");
  const root = createRoot(host);
  const type = (selector: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const option = (name: string) =>
    Array.from(host.querySelectorAll<HTMLButtonElement>("button[aria-checked]")).find(
      (item) => item.textContent === name,
    );
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(host.querySelector("#mcp-name")).not.toBeNull());
    await vi.waitFor(() => expect(option("Ada")?.disabled).toBe(false));
    await act(async () => {
      type("#mcp-name", "docs");
      type("#mcp-endpoint", "https://mcp.example.test/mcp");
    });
    await act(async () => option("Ada")!.click());
    const addServer = Array.from(host.querySelectorAll("button")).find(
      (item) => item.textContent === "Add server",
    );
    await act(async () => addServer?.click());
    await vi.waitFor(() =>
      expect(mocks.createForBots).toHaveBeenCalledWith(
        expect.objectContaining({ botIds: ["bot_2"] }),
      ),
    );
    // The form closes once the save has finished, with no error.
    await vi.waitFor(() => expect(host.querySelector("#mcp-name")).toBeNull());
    expect(host.textContent).not.toContain("Could not add MCP server");
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.agents).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows an organization server the member cannot manage without its actions", async () => {
  mocks.list
    .mockReset()
    .mockResolvedValue([
      { ...oauthServer("Shared"), organization: true, manageable: false, oauthStatus: "reconnect" },
    ]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay("Shared")));
    await vi.waitFor(() => expect(host.textContent).toContain("Organization"));
    expect(host.textContent).toContain("https://provider.example.com/mcp");
    expect(host.querySelector("#mcp-name")).toBeNull();
    expect(host.querySelector('button[aria-label="Actions for Shared"]')).toBeNull();
    expect(host.textContent).not.toContain("Reconnect OAuth");
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  ["its shell's Space", "space_1"],
  ["the Space a shell without a saved one acts in", null],
])("lets an organization admin add a server for the organization of %s", async (_, bound) => {
  // Another tab selected a Space in Globex; this overlay saves to space_1, in Acme.
  api.me.mockReset().mockResolvedValue({ spaceId: "space_1" });
  organizations.current = {
    organizations: [
      { id: "org_1", name: "Acme", role: "admin", memberCount: 3, spaceIds: ["space_1"] },
      { id: "org_2", name: "Globex", role: "admin", memberCount: 3, spaceIds: ["space_2"] },
    ],
    activeOrganizationId: "org_2",
  };
  const created = { ...server("docs"), organization: true } as McpServer;
  mocks.list.mockReset().mockResolvedValueOnce([]).mockResolvedValue([created]);
  mocks.create.mockReset();
  mocks.createForOrganization.mockReset().mockResolvedValue(created);
  mocks.test.mockReset().mockResolvedValue(created);
  access.bots.mockResolvedValue([
    { id: "bot_1", name: "Ada", color: "#F97316" },
    { id: "bot_2", name: "Grace", color: "#6366F1" },
  ]);
  const host = document.createElement("div");
  const root = createRoot(host);
  const type = (selector: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  try {
    await act(async () =>
      root.render(<SpaceRpcProvider spaceId={bound}>{overlay()}</SpaceRpcProvider>),
    );
    await vi.waitFor(() => expect(button("Ada")).toBeDefined());
    await vi.waitFor(() => expect(button("Acme")).toBeDefined());
    expect(button("Globex")).toBeUndefined();
    await act(async () => {
      type("#mcp-name", "docs");
      type("#mcp-endpoint", "https://mcp.example.test/mcp");
    });
    await act(async () => button("Acme")?.click());
    // Every agent can use an organization server, so there is no agent choice.
    expect(button("Ada")).toBeUndefined();
    await act(async () => button("Add server")?.click());
    await vi.waitFor(() =>
      expect(mocks.createForOrganization).toHaveBeenCalledWith(
        expect.objectContaining({ name: "docs", endpoint: "https://mcp.example.test/mcp" }),
      ),
    );
    expect(mocks.create).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows the Redirect URI inside Advanced before a client ID is typed and links known issuers", async () => {
  const srv = {
    ...server("gmail"),
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    oauthClientId: null,
    oauthAuthorizationServer: "https://accounts.google.com",
    oauthRedirectUri: "https://deploy.example.test/mcp/oauth/callback",
  } as McpServer;
  mocks.list.mockReset().mockResolvedValue([srv]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(overlay(srv.id)));
    const advanced = await vi.waitFor(() => {
      const button = Array.from(host.querySelectorAll("button")).find(
        (item) => item.textContent === "Advanced",
      );
      expect(button).toBeDefined();
      return button;
    });
    await act(async () => advanced?.click());
    expect(host.querySelector<HTMLInputElement>("#mcp-oauth-client-id")?.value).toBe("");
    expect(host.querySelector<HTMLInputElement>("#mcp-oauth-redirect-uri")?.value).toBe(
      "https://deploy.example.test/mcp/oauth/callback",
    );
    const link = host.querySelector("a");
    expect(link?.textContent).toContain("Create Google OAuth client");
  } finally {
    await act(async () => root.unmount());
  }
});

it("picks a saved OAuth client on a personal server and hides inline client inputs", async () => {
  const savedClient = {
    id: "client-google-personal",
    name: "Google (Personal)",
    clientId: "cid-google.apps.example.test",
    hasSecret: true,
    authorizationServer: "https://accounts.example.test/",
    serverCount: 1,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
  const created = {
    ...oauthServer("Calendar"),
    oauthStatus: "none",
    oauthClientId: savedClient.clientId,
    oauthClientRefId: savedClient.id,
    oauthClientName: savedClient.name,
  } as McpServer;
  oauthClientMocks.list.mockResolvedValue([savedClient]);
  mocks.list.mockReset().mockResolvedValueOnce([]).mockResolvedValue([created]);
  mocks.create.mockReset().mockResolvedValue(created);
  const host = document.createElement("div");
  const root = createRoot(host);
  const type = (selector: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(button("Advanced")).toBeDefined());
    await act(async () => button("Advanced")?.click());
    await vi.waitFor(() => expect(button("Google (Personal)")).toBeDefined());
    // Friendly name is shown, never the raw saved client ID.
    expect(host.textContent).not.toContain("client-google-personal");
    expect(host.querySelector("#mcp-oauth-client-id")).not.toBeNull();

    await act(async () => button("Google (Personal)")?.click());
    expect(host.querySelector("#mcp-oauth-client-id")).toBeNull();
    expect(host.querySelector("#mcp-oauth-client-secret")).toBeNull();

    await act(async () => {
      type("#mcp-name", "Calendar");
      type("#mcp-endpoint", "https://calendar.example.test/mcp");
    });
    await act(async () => button("Add server")?.click());
    await vi.waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Calendar",
          endpoint: "https://calendar.example.test/mcp",
          oauthClientRefId: "client-google-personal",
        }),
      ),
    );
    expect(mocks.create.mock.calls[0]?.[0].oauthClient).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it("saves a newly entered OAuth client for reuse and attaches it to the server", async () => {
  const createdServer = { ...oauthServer("Gmail"), oauthStatus: "none" } as McpServer;
  mocks.list.mockReset().mockResolvedValueOnce([]).mockResolvedValue([createdServer]);
  mocks.create.mockReset().mockResolvedValue(createdServer);
  const host = document.createElement("div");
  const root = createRoot(host);
  const type = (selector: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(button("Advanced")).toBeDefined());
    await act(async () => button("Advanced")?.click());
    await act(async () => {
      type("#mcp-name", "Gmail");
      type("#mcp-endpoint", "https://gmail.example.test/mcp");
      type("#mcp-oauth-client-id", "cid-work");
      type("#mcp-oauth-client-secret", "secret-work");
    });
    const saveBox = host.querySelector<HTMLButtonElement>("#mcp-save-oauth-client");
    expect(saveBox).not.toBeNull();
    await act(async () => saveBox?.click());
    expect(button("Add server")?.disabled).toBe(true);
    await act(async () => type("#mcp-oauth-client-name", "Google (Work)"));
    expect(button("Add server")?.disabled).toBe(false);
    await act(async () => button("Add server")?.click());
    // One save: the server creates the client and links it.
    await vi.waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Gmail",
          newOAuthClient: {
            name: "Google (Work)",
            clientId: "cid-work",
            clientSecret: "secret-work",
          },
        }),
      ),
    );
    expect(mocks.create.mock.calls[0]?.[0].oauthClient).toBeUndefined();
    expect(oauthClientMocks.create).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps a typed OAuth client on the server when an older API has no saved clients", async () => {
  const createdServer = { ...oauthServer("Gmail"), oauthStatus: "none" } as McpServer;
  mocks.list.mockReset().mockResolvedValueOnce([]).mockResolvedValue([createdServer]);
  mocks.create.mockReset().mockResolvedValue(createdServer);
  oauthClientMocks.list.mockReset().mockRejectedValue(new Error("Unknown procedure"));
  const host = document.createElement("div");
  const root = createRoot(host);
  const type = (selector: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(oauthClientMocks.list).toHaveBeenCalled());
    await vi.waitFor(() => expect(button("Advanced")).toBeDefined());
    expect(host.textContent).not.toContain("Could not load MCP servers");
    await act(async () => button("Advanced")?.click());
    await act(async () => {
      type("#mcp-name", "Gmail");
      type("#mcp-endpoint", "https://gmail.example.test/mcp");
      type("#mcp-oauth-client-id", "cid-work");
      type("#mcp-oauth-client-secret", "secret-work");
    });
    expect(host.querySelector("#mcp-save-oauth-client")).toBeNull();
    await act(async () => button("Add server")?.click());
    await vi.waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          oauthClient: expect.objectContaining({
            clientId: "cid-work",
            clientSecret: "secret-work",
          }),
        }),
      ),
    );
    expect(mocks.create.mock.calls[0]?.[0].newOAuthClient).toBeUndefined();
    expect(host.textContent).not.toContain("Could not load MCP servers");
  } finally {
    await act(async () => root.unmount());
  }
});

it("drops a saved OAuth client it cannot confirm is bound when switching a server to stdio", async () => {
  const linked = {
    ...oauthServer("Gmail"),
    slug: "gmail",
    description: "",
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    oauthClientRefId: "client-unlisted",
    oauthClientName: "Google",
  } as unknown as McpServer;
  mocks.list.mockReset().mockResolvedValue([linked]);
  mocks.update.mockReset().mockResolvedValue(linked);
  oauthClientMocks.list.mockReset().mockRejectedValue(new Error("Unavailable"));
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  try {
    await act(async () => root.render(overlay("Gmail")));
    await vi.waitFor(() => expect(oauthClientMocks.list).toHaveBeenCalled());
    await vi.waitFor(() => expect(button("STDIO")).toBeDefined());
    await act(async () => button("STDIO")?.click());
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>("#mcp-command")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "npx");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Save")?.click());
    await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update.mock.calls[0]?.[0].config).toMatchObject({
      transport: "stdio",
      oauthClientRefId: null,
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("manages saved OAuth clients: rename and delete with linked server count confirmation", async () => {
  const savedClient = {
    id: "client-1",
    name: "Google (Personal)",
    clientId: "cid-1",
    hasSecret: true,
    authorizationServer: "https://accounts.example.test/",
    serverCount: 2,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
  oauthClientMocks.list.mockResolvedValue([savedClient]);
  oauthClientMocks.update.mockResolvedValue({ ...savedClient, name: "Google (Main)" });
  oauthClientMocks.remove.mockResolvedValue({ ok: true });
  mocks.list.mockReset().mockResolvedValue([oauthServer("Gmail")]);
  const host = document.createElement("div");
  const root = createRoot(host);
  const type = (selector: string, value: string) => {
    const input = host.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(button("Saved OAuth clients")).toBeDefined());
    await act(async () => button("Saved OAuth clients")?.click());
    expect(host.textContent).toContain("Google (Personal)");

    // Rename
    await act(async () => button("Edit")?.click());
    await act(async () => type("#saved-oauth-client-name", "Google (Main)"));
    await act(async () => button("Save")?.click());
    await vi.waitFor(() =>
      expect(oauthClientMocks.update).toHaveBeenCalledWith({
        id: "client-1",
        name: "Google (Main)",
      }),
    );

    // Delete with confirmation
    await vi.waitFor(() => expect(button("Delete")).toBeDefined());
    await act(async () => button("Delete")?.click());
    expect(host.textContent).toContain("Delete Google (Personal)?");
    const confirmButtons = Array.from(host.querySelectorAll("button")).filter(
      (item) => item.textContent === "Delete",
    );
    await act(async () => confirmButtons.at(-1)?.click());
    await vi.waitFor(() =>
      expect(oauthClientMocks.remove).toHaveBeenCalledWith({ id: "client-1" }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("lists a server's accounts under it and adds one with its own header and a saved OAuth client", async () => {
  oauthClientMocks.list.mockResolvedValue([
    {
      id: "client-work",
      name: "Google (Work)",
      clientId: "cid-work",
      hasSecret: true,
      authorizationServer: null,
      serverCount: 0,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
  ]);
  const personal = { ...oauthServer("gmail"), name: "Gmail", headerKeys: ["X-Api-Key"] };
  const home = { ...oauthServer("gmail-home"), name: "Gmail (Home)", accountOfId: "gmail" };
  mocks.list
    .mockReset()
    .mockResolvedValue([home, personal, { ...oauthServer("docs"), name: "Docs" }]);
  mocks.addAccount.mockReset().mockResolvedValue({ ...home, id: "gmail-work" });
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(host.textContent).toContain("Gmail (Home)"));
    const names = Array.from(host.querySelectorAll('[data-testid="mcp-server"]')).map(
      (row) => row.querySelector("span")?.textContent,
    );
    expect(names).toEqual(["Gmail", "Gmail (Home)", "Docs"]);

    await act(async () => button("Add account")?.click());
    const type = async (input: HTMLInputElement, value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type(host.querySelector<HTMLInputElement>("#mcp-account-name")!, "Work");
    // The header name follows the server's; the value is the account's own.
    await type(host.querySelector<HTMLInputElement>('[aria-label="Header value"]')!, "work-key");
    await act(async () => button("Google (Work)")?.click());
    await act(async () => button("Add account")?.click());
    await vi.waitFor(() =>
      expect(mocks.addAccount).toHaveBeenCalledWith({
        id: "gmail",
        name: "Work",
        headers: { "X-Api-Key": "work-key" },
        oauthClientRefId: "client-work",
      }),
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("adds an account to a remote server with a remote form after editing a stdio server", async () => {
  const local = {
    id: "local",
    slug: "local",
    name: "Local",
    transport: "stdio",
    endpoint: null,
    command: "npx",
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    oauthStatus: "none",
    oauthClientId: null,
    health: { status: "ok" },
    enabled: true,
  } as unknown as McpServer;
  mocks.list.mockReset().mockResolvedValue([local, { ...oauthServer("gmail"), name: "Gmail" }]);
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find(
      (item) => item.textContent === label || item.getAttribute("aria-label") === label,
    );
  try {
    await act(async () => root.render(overlay("local")));
    await vi.waitFor(() => expect(button("Back")).toBeDefined());
    await act(async () => button("Back")?.click());
    const addGmailAccount = () => {
      const row = Array.from(host.querySelectorAll('[data-testid="mcp-server"]')).find((item) =>
        item.textContent?.includes("Gmail"),
      );
      return Array.from(row?.querySelectorAll("button") ?? []).find(
        (item) => item.textContent === "Add account",
      );
    };
    await vi.waitFor(() => expect(addGmailAccount()).toBeDefined());
    await act(async () => addGmailAccount()?.click());
    await act(async () => {
      const input = host.querySelector<HTMLInputElement>("#mcp-oauth-client-id")!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "work-client",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.querySelector("#mcp-oauth-client-id")).not.toBeNull();
    // The authorization server is asked for a stdio client only; a remote one discovers it.
    expect(host.querySelector("#mcp-oauth-authorization-server")).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it("offers accounts of a local server only to a member who may add local servers", async () => {
  const local = { ...server("Local", "ok"), slug: "local", spaceId: "space_1" } as McpServer;
  mocks.list.mockReset().mockResolvedValue([local, { ...oauthServer("gmail"), name: "Gmail" }]);
  const host = document.createElement("div");
  const root = createRoot(host);
  const addAccount = (name: string) => {
    const row = Array.from(host.querySelectorAll('[data-testid="mcp-server"]')).find((item) =>
      item.textContent?.includes(name),
    );
    return Array.from(row?.querySelectorAll("button") ?? []).find(
      (item) => item.textContent === "Add account",
    );
  };
  try {
    await act(async () => root.render(overlay(undefined, false)));
    await vi.waitFor(() => expect(addAccount("Gmail")).toBeDefined());
    expect(addAccount("Local")).toBeUndefined();

    await act(async () => root.render(overlay(undefined, true)));
    await vi.waitFor(() => expect(addAccount("Local")).toBeDefined());
  } finally {
    await act(async () => root.unmount());
  }
});

it("adds a local server's account with its own arguments, never showing the server's", async () => {
  const local = {
    ...server("Local", "ok"),
    slug: "local",
    spaceId: "space_1",
    command: "npx",
    hasArgs: true,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
  } as unknown as McpServer;
  mocks.list.mockReset().mockResolvedValue([local]);
  mocks.addAccount.mockReset().mockResolvedValue({ ...local, id: "local-work" });
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    Array.from(host.querySelectorAll("button")).find((item) => item.textContent === label);
  const type = async (input: HTMLInputElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  try {
    await act(async () => root.render(overlay()));
    await vi.waitFor(() => expect(button("Add account")).toBeDefined());
    await act(async () => button("Add account")?.click());
    const args = host.querySelector<HTMLInputElement>("#mcp-account-args")!;
    expect(args.value).toBe("");
    await type(host.querySelector<HTMLInputElement>("#mcp-account-name")!, "Work");
    await type(args, " --profile  work ");
    await act(async () => button("Add account")?.click());
    await vi.waitFor(() =>
      expect(mocks.addAccount).toHaveBeenCalledWith(
        expect.objectContaining({ id: "Local", name: "Work", args: ["--profile", "work"] }),
      ),
    );
  } finally {
    await act(async () => root.unmount());
  }
});
