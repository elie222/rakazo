// @vitest-environment jsdom
import type { CapabilityInstall, ConnectionCatalogItem, McpServer } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ManageView } from "./manage-view";
import type { TileContext } from "./parts";
import type { PluginConnections } from "./use-plugin-connections";

const api = vi.hoisted(() => ({ mcp: { servers: { update: vi.fn() } } }));
const connectMcpOauth = vi.hoisted(() => vi.fn());
vi.mock("../../lib/query/rpc", () => ({
  rpc: api,
  rpcForSpace: () => api,
  createSpaceRpc: () => api,
  selectedSpaceId: () => "space-1",
}));
vi.mock("../../lib/integrations/mcp-connect", () => ({
  connectMcpOauth,
  mcpOAuthRedirectUri: () => "https://app.example.test/mcp/oauth/callback",
}));
vi.mock("./parts", () => ({
  ConnectionStatus: () => null,
  ConnectorIcon: () => null,
  ViewTitle: () => null,
}));
vi.mock("../../components/integrations/plugin-marketplace", () => ({
  PluginLogo: () => null,
  ROW_BUTTON: "",
  ROW_HOVER: "",
  ROW_SHELL: "",
}));
vi.mock("../../components/integrations/space-availability", () => ({
  AvailabilityControl: () => null,
  AvailabilityLabel: () => null,
}));

function source(id: string, name: string): CapabilityInstall {
  return {
    id,
    name,
    kind: "api",
    source: "https://example.test/openapi.json",
  } as CapabilityInstall;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("names each Remove button after the source it removes", () => {
  const sources = [source("src-billing", "Billing API"), source("src-docs", "Docs GraphQL")];
  const state = {
    mcpError: null,
    mcpQuery: { refetch: vi.fn() },
    sources,
    pending: null,
    refresh: vi.fn(),
  } as unknown as PluginConnections;

  act(() => {
    root.render(
      <ManageView
        state={state}
        tileContext={{} as TileContext}
        connectedItems={[]}
        connectorInstalls={[]}
        standaloneServers={[]}
        appCount={sources.length}
        sourceError={null}
        confirmingSource={null}
        onRemoveSource={vi.fn()}
        installedSelection={vi.fn()}
        pluginServers={() => []}
        onOpenPlugin={vi.fn()}
        onBack={vi.fn()}
      />,
    );
  });

  const removeButtons = [...host.querySelectorAll("button")].filter(
    (button) => button.textContent === "Remove",
  );
  const described = removeButtons.map((button) => {
    const id = button.getAttribute("aria-describedby") ?? "";
    return document.getElementById(id)?.textContent;
  });
  expect(described).toEqual(["Billing API", "Docs GraphQL"]);
});

it("lets connected apps open and remove from Your apps without an Added button", async () => {
  const item = {
    connectorId: "composio",
    slug: "postiz",
    name: "Postiz",
    logo: null,
    connected: true,
    noAuth: false,
  } as ConnectionCatalogItem;
  const onOpenApp = vi.fn();
  const uninstall = vi.fn();
  const state = {
    mcpError: null,
    mcpQuery: { refetch: vi.fn() },
    sources: [],
    connections: [],
    pending: null,
    refresh: vi.fn(),
    uninstall,
  } as unknown as PluginConnections;
  const tileContext = {
    connections: state,
    pluginForApp: new Map(),
    onOpenApp,
    onOpenDetail: vi.fn(),
  } as unknown as TileContext;

  await act(async () => {
    root.render(
      <ManageView
        state={state}
        tileContext={tileContext}
        connectedItems={[item]}
        connectorInstalls={[]}
        standaloneServers={[]}
        appCount={1}
        sourceError={null}
        confirmingSource={null}
        onRemoveSource={vi.fn()}
        installedSelection={vi.fn()}
        pluginServers={() => []}
        onOpenPlugin={vi.fn()}
        onBack={vi.fn()}
      />,
    );
  });

  const buttons = [...host.querySelectorAll("button")];
  expect(buttons.some((button) => button.textContent === "Added")).toBe(false);
  await act(async () => {
    buttons.find((button) => button.textContent === "Postiz")?.click();
  });
  expect(onOpenApp).toHaveBeenCalledWith(item);

  const removeButton = host.querySelector<HTMLButtonElement>('button[aria-label="Remove Postiz"]');
  expect(removeButton).not.toBeNull();
  await act(async () => {
    removeButton?.click();
  });
  expect(uninstall).toHaveBeenCalledWith(item);
});

it("disables Remove for other connected apps while another uninstall is pending", async () => {
  const first = {
    connectorId: "composio",
    slug: "screenshotone",
    name: "ScreenshotOne",
    logo: null,
    connected: true,
    noAuth: false,
  } as ConnectionCatalogItem;
  const second = {
    connectorId: "composio",
    slug: "postiz",
    name: "Postiz",
    logo: null,
    connected: true,
    noAuth: false,
  } as ConnectionCatalogItem;
  const state = {
    mcpError: null,
    mcpQuery: { refetch: vi.fn() },
    sources: [],
    connections: [],
    pending: "uninstall:composio:screenshotone",
    refresh: vi.fn(),
    uninstall: vi.fn(),
  } as unknown as PluginConnections;
  const tileContext = {
    connections: state,
    pluginForApp: new Map(),
    onOpenApp: vi.fn(),
    onOpenDetail: vi.fn(),
  } as unknown as TileContext;

  await act(async () => {
    root.render(
      <ManageView
        state={state}
        tileContext={tileContext}
        connectedItems={[first, second]}
        connectorInstalls={[]}
        standaloneServers={[]}
        appCount={2}
        sourceError={null}
        confirmingSource={null}
        onRemoveSource={vi.fn()}
        installedSelection={vi.fn()}
        pluginServers={() => []}
        onOpenPlugin={vi.fn()}
        onBack={vi.fn()}
      />,
    );
  });

  expect(host.textContent).toContain("Removing…");
  const removeButton = host.querySelector<HTMLButtonElement>('button[aria-label="Remove Postiz"]');
  expect(removeButton?.disabled).toBe(true);
});

it("signs in after saving a client even when the list cannot be read again", async () => {
  api.mcp.servers.update.mockResolvedValue({});
  connectMcpOauth.mockResolvedValue("connected");
  const server = {
    id: "mcp-1",
    slug: "custom",
    name: "Custom MCP",
    description: "",
    transport: "streamable_http",
    endpoint: "https://mcp.example.test/mcp",
    headerKeys: [],
    oauthStatus: "none",
    oauthClientId: null,
    enabled: true,
    verbatimResults: false,
    health: { status: "error", message: null, code: MCP_OAUTH_CLIENT_REQUIRED },
  } as unknown as McpServer;
  const state = {
    mcpError: null,
    mcpQuery: { refetch: vi.fn() },
    sources: [],
    pending: null,
    refresh: vi.fn().mockRejectedValue(new Error("offline")),
  } as unknown as PluginConnections;
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ManageView
          state={state}
          tileContext={{} as TileContext}
          connectedItems={[]}
          connectorInstalls={[]}
          standaloneServers={[server]}
          appCount={1}
          sourceError={null}
          confirmingSource={null}
          onRemoveSource={vi.fn()}
          installedSelection={vi.fn()}
          pluginServers={() => []}
          onOpenPlugin={vi.fn()}
          onBack={vi.fn()}
        />
      </QueryClientProvider>,
    );
  });
  await act(async () =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === "Add client")!.click(),
  );
  const clientId = host.querySelector<HTMLInputElement>('input[id$="-client-id"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      clientId,
      "test-client",
    );
    clientId.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => clientId.form!.requestSubmit());

  expect(api.mcp.servers.update).toHaveBeenCalledOnce();
  expect(connectMcpOauth).toHaveBeenCalledWith(
    "mcp-1",
    "space-1",
    undefined,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(host.querySelector('[data-testid="mcp-oauth-client-setup"]')).toBeNull();
});
