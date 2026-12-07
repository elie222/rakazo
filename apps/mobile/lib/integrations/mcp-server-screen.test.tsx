// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import McpServerRoute from "../../app/(settings)/mcp-server";
import { rpc } from "../api/api";
import { formRead, queryClient, rpcQuery } from "../query/query";

const back = vi.fn();
const push = vi.fn();
const alert = vi.hoisted(() => vi.fn());
const clipboard = vi.hoisted(() => ({ copy: vi.fn(async () => true) }));
const openExternalUrl = vi.hoisted(() => vi.fn(async () => undefined));
const navigation = vi.hoisted(() => ({ options: {} as Record<string, unknown> }));
vi.mock("expo-clipboard", () => ({ setStringAsync: clipboard.copy }));
vi.mock("../platform/open-url", () => ({ openExternalUrl }));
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
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../native/announce", () => ({ announceToScreenReader: vi.fn() }));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("../api/user-error", () => ({
  errorText: (_: unknown, fallback = "Something went wrong. Try again.") => fallback,
}));
vi.mock("../native/native-controls", () => ({ iosAtLeast: () => false }));
vi.mock("../query/screen-query", async () => {
  const { queryClient } = await import("../query/query");
  return {
    useScreenQuery: (read: Parameters<typeof useQuery>[0], options?: { enabled?: boolean }) =>
      useQuery({ ...read, enabled: options?.enabled }, queryClient),
  };
});
vi.mock("expo-router", () => ({
  useNavigation: () => ({
    setOptions: (options: Record<string, unknown>) => Object.assign(navigation.options, options),
  }),
  useLocalSearchParams: () => ({ id: "srv-1" }),
  useRouter: () => ({ back, push }),
}));
vi.mock("../../components/ui/menu-picker", () => ({
  MenuPicker: ({
    label,
    choices,
    onChange,
  }: {
    label: string;
    choices: Array<{ key: string; label: string }>;
    onChange: (key: string) => void;
  }) => (
    <div>
      <span>{label}</span>
      {choices.map((choice) => (
        <button key={choice.key} type="button" onClick={() => onChange(choice.key)}>
          {choice.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../components/bots/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => <i>✓</i> }));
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
vi.mock("../../components/native/native-segmented-control", () => ({
  NativeSegmentedControl: ({
    options,
    onChange,
  }: {
    options: { value: string; label: string }[];
    onChange: (value: string) => void;
  }) => (
    <>
      {options.map((option) => (
        <button key={option.value} type="button" onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </>
  ),
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsFooter: ({ children }: { children: string }) => <p>{children}</p>,
  SettingsGroup: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
  SettingsInputRow: ({
    accessibilityLabel,
    placeholder,
    value,
    onChangeText,
  }: {
    accessibilityLabel?: string;
    placeholder?: string;
    value?: string;
    onChangeText?: (text: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
  SettingsSwitch: ({
    label,
    value,
    onChange,
  }: {
    label: string;
    value: boolean;
    onChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={label}
      checked={value}
      onChange={(event) => onChange(event.target.checked)}
    />
  ),
  SettingsRow: ({
    title,
    detail,
    value,
    trailing,
    disabled,
    accessibilityLabel,
    onPress,
  }: {
    title: string;
    detail?: string;
    value?: string;
    trailing?: ReactNode;
    disabled?: boolean;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => (
    <button type="button" aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {value === undefined ? title : `${title}: ${value}`}
      {detail ? ` (${detail})` : ""}
      {trailing}
    </button>
  ),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    Pressable: View,
    ScrollView: View,
    Text: View,
    ActivityIndicator: () => <span role="status" />,
    Alert: { alert },
    StyleSheet: { create: (styles: unknown) => styles },
  };
});

const remote = {
  id: "srv-1",
  spaceId: "space-1",
  slug: "tracker",
  name: "Tracker",
  description: "",
  transport: "streamable_http",
  endpoint: "https://tracker.example.test/mcp",
  command: null,
  hasArgs: false,
  envKeys: [],
  fileKeys: [],
  headerKeys: ["x-api-key"],
  hasSecret: true,
  oauthStatus: "none",
  oauthClientId: null,
  health: { status: "ok", message: null, toolCount: 3, checkedAt: null },
  enabled: true,
  verbatimResults: false,
  revision: 1,
  allBots: true,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};

let server: Record<string, unknown> = remote;
let savedClients: Array<Record<string, unknown>> = [];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The server status text both apps share is translated at run time, so it needs a locale.
  i18n.load("en", {});
  i18n.activate("en");
  queryClient.clear();
  server = remote;
  savedClients = [];
  vi.mocked(rpc).mockImplementation((async (path: string) => {
    if (path === "mcp/servers/list") return [server];
    if (path === "mcp/oauthClients/list") return savedClients;
    if (path === "bots/list")
      return [
        { id: "bot-1", name: "Chief", archivedAt: null },
        { id: "bot-2", name: "Scout", archivedAt: null },
        { id: "bot-old", name: "Retired", archivedAt: "2026-10-01T00:00:00.000Z" },
      ];
    if (path === "mcp/assignments/all") return [];
    if (path === "mcp/servers/tools")
      return [
        {
          name: "create_issue",
          description: "Create an issue",
          approvalKey: "mcp__tracker__create_issue",
        },
      ];
    if (path === "approvalRules/effective")
      return { target: { scope: "account", spaceId: "space-1" }, rules: [], mode: "ask" };
    return server;
  }) as never);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  navigation.options = {};
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => root.render(<McpServerRoute />));
  await act(flush);
}
/** Taps the header's Save; false when it is disabled. */
async function save() {
  const headerRight = navigation.options.headerRight as () => ReactNode;
  const header = container.appendChild(document.createElement("header"));
  const headerRoot = createRoot(header);
  await act(async () => headerRoot.render(headerRight()));
  const button = header.querySelector("button") as HTMLButtonElement;
  const enabled = !button.disabled;
  await act(async () => button.click());
  await act(async () => headerRoot.unmount());
  await act(flush);
  return enabled;
}
async function type(label: string, text: string) {
  const input = container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function tap(text: string) {
  const button = [...container.querySelectorAll("button")].find(
    (item) => item.textContent === text,
  );
  await act(async () => button?.click());
}
const writes = () =>
  vi
    .mocked(rpc)
    .mock.calls.filter(
      ([path]) =>
        ![
          "mcp/servers/list",
          "mcp/oauthClients/list",
          "bots/list",
          "mcp/assignments/all",
          "approvalRules/effective",
        ].includes(path),
    )
    .map(([path, body]) => [path, body]);

it("saves a new name and token while keeping the stored header", async () => {
  await render();
  expect(container.textContent).toContain("Status: Connected");
  expect(await save()).toBe(false);

  await type("Name", "Issue tracker");
  await type("Bearer token", "token-placeholder");
  expect(await save()).toBe(true);
  expect(writes()).toEqual([
    [
      "mcp/servers/update",
      {
        id: "srv-1",
        config: {
          slug: "tracker",
          name: "Issue tracker",
          description: "",
          enabled: true,
          verbatimResults: false,
          transport: "streamable_http",
          endpoint: "https://tracker.example.test/mcp",
          headers: { "x-api-key": "" },
          secret: "token-placeholder",
        },
      },
    ],
  ]);
});

it("limits the server to chosen bots without touching its settings", async () => {
  await render();
  await tap("Chosen bots");
  expect(container.textContent).not.toContain("Retired");
  await tap("Scout");
  expect(await save()).toBe(true);
  expect(writes()).toEqual([
    ["mcp/servers/agents", { id: "srv-1", allBots: false, botIds: ["bot-2"] }],
  ]);
});

it("lets a stdio server's bots change but not its launch settings", async () => {
  server = { ...remote, transport: "stdio", endpoint: null, command: "npx", headerKeys: [] };
  await render();
  expect(container.querySelector('input[aria-label="Name"]')).toBeNull();
  expect(container.textContent).toContain("npx");
  await tap("Chosen bots");
  await tap("Chief");
  expect(await save()).toBe(true);
  expect(writes()).toEqual([
    ["mcp/servers/agents", { id: "srv-1", allBots: false, botIds: ["bot-1"] }],
  ]);
});

it("tests the connection", async () => {
  await render();
  await tap("Test connection");
  await act(flush);
  expect(writes()).toEqual([["mcp/servers/test", { id: "srv-1" }]]);
});

it("lists the server's tools for their approvals only once they are opened", async () => {
  await render();
  expect(writes()).toEqual([]);
  await tap("Tool permissions");
  await act(flush);
  expect(writes()).toEqual([["mcp/servers/tools", { id: "srv-1" }]]);
  expect(container.textContent).toContain("Create issue");
  expect(container.textContent).toContain("Default");
});

it("lets the server's startup deadline govern the tools request", async () => {
  await render();
  await tap("Tool permissions");
  await act(flush);
  expect(vi.mocked(rpc)).toHaveBeenCalledWith(
    "mcp/servers/tools",
    { id: "srv-1" },
    expect.objectContaining({ timeoutMs: null }),
  );
});

const updates = () =>
  writes()
    .filter(([path]) => path === "mcp/servers/update")
    .map(([, body]) => (body as { config: Record<string, unknown> }).config);

it("replaces the stored header when it is renamed with a new value", async () => {
  await render();
  await tap("Advanced: In use");
  await type("Header name", "Authorization");
  expect(await save()).toBe(false);
  await type("Header value", "header-placeholder");
  expect(await save()).toBe(true);
  expect(updates()).toEqual([
    expect.objectContaining({ headers: { Authorization: "header-placeholder" } }),
  ]);
});

it("removes the stored header when its name is cleared", async () => {
  await render();
  await tap("Advanced: In use");
  await type("Header name", "");
  expect(await save()).toBe(true);
  expect(updates()).toEqual([expect.objectContaining({ headers: {} })]);
});

it("puts a header value typed without a name in Authorization, as web does", async () => {
  await render();
  await tap("Advanced: In use");
  await type("Header name", "");
  await type("Header value", "header-placeholder");
  expect(await save()).toBe(true);
  expect(updates()).toEqual([
    expect.objectContaining({ headers: { Authorization: "header-placeholder" } }),
  ]);
});

it("asks for the OAuth client secret only once a client ID is typed", async () => {
  await render();
  await tap("Advanced: In use");
  const secret = () =>
    container.querySelector('input[aria-label="OAuth client secret (optional)"]');
  expect(secret()).toBeNull();
  await type("OAuth client ID (optional)", "client-placeholder");
  await type("OAuth client secret (optional)", "secret-placeholder");
  expect(await save()).toBe(true);
  expect(updates()).toEqual([
    expect.objectContaining({
      oauthClient: { clientId: "client-placeholder", clientSecret: "secret-placeholder" },
    }),
  ]);
});

it("offers the OAuth client fields instead of a sign-in the server would refuse", async () => {
  server = {
    ...remote,
    accountOfId: "srv-parent",
    oauthStatus: "none",
    health: { ...remote.health, status: "error", code: "MCP_OAUTH_CLIENT_REQUIRED", toolCount: 0 },
  };
  await render();
  expect(container.textContent).toContain("Needs an OAuth client ID");
  expect(container.textContent).not.toContain("Connect");
  // The screen opens Advanced itself for a server that needs a client.
  expect(container.querySelector('input[aria-label="OAuth client ID (optional)"]')).not.toBeNull();
});

it("lists a server's accounts in another Space but adds them only where it was added", async () => {
  const account = { ...remote, id: "srv-1-team", name: "Tracker (Team)", accountOfId: "srv-1" };
  const read = vi.mocked(rpc).getMockImplementation()!;
  vi.mocked(rpc).mockImplementation((async (path: string, ...rest: unknown[]) =>
    path === "mcp/servers/list"
      ? [server, account]
      : read(path as never, ...(rest as []))) as never);

  server = { ...remote, spaceId: "space-2" };
  await render();
  expect(container.textContent).toContain("Tracker (Team)");
  expect(container.textContent).not.toContain("Add account");

  await act(async () => root.unmount());
  root = createRoot(container);
  queryClient.clear();
  server = remote;
  await render();
  expect(container.textContent).toContain("Add account");
});

it("goes back when the server was deleted elsewhere", async () => {
  const read = vi.mocked(rpc).getMockImplementation();
  vi.mocked(rpc).mockImplementation(((path: string, ...rest: unknown[]) =>
    path === "mcp/servers/list"
      ? Promise.resolve([])
      : read?.(path as never, ...(rest as []))) as never);
  await render();
  expect(back).toHaveBeenCalledTimes(1);
});

it("saves the transport, an OAuth client and whole tool results", async () => {
  await render();
  await tap("Advanced: In use");
  await tap("SSE");
  await type("OAuth client ID (optional)", "client-placeholder");
  await type("Scopes (optional)", "openid email");
  await act(async () =>
    (
      container.querySelector('input[aria-label="Keep tool results whole"]') as HTMLInputElement
    ).click(),
  );
  expect(await save()).toBe(true);
  expect(updates()).toEqual([
    expect.objectContaining({
      transport: "sse",
      headers: { "x-api-key": "" },
      verbatimResults: true,
      oauthClient: { clientId: "client-placeholder", scope: "openid email" },
    }),
  ]);
});

it("marks Advanced only when the server uses one of its settings", async () => {
  await render();
  expect(container.textContent).toContain("Advanced: In use");
  await act(async () => root.unmount());
  queryClient.clear();
  server = { ...remote, headerKeys: [] };
  root = createRoot(container);
  await render();
  expect(container.textContent).toContain("Advanced");
  expect(container.textContent).not.toContain("In use");
});

it("shows the stored OAuth client ID and removes the client when it is cleared", async () => {
  server = { ...remote, oauthClientId: "stored-client" };
  await render();
  await tap("Advanced: In use");
  const clientId = container.querySelector(
    'input[aria-label="OAuth client ID (optional)"]',
  ) as HTMLInputElement;
  expect(clientId.value).toBe("stored-client");
  await type("OAuth client ID (optional)", "");
  expect(await save()).toBe(true);
  expect(updates()).toEqual([expect.objectContaining({ oauthClient: null })]);
});

it("saves new settings and bot access in one write", async () => {
  await render();
  await type("Name", "Issue tracker");
  await tap("Chosen bots");
  await tap("Scout");
  expect(await save()).toBe(true);
  expect(writes()).toEqual([
    [
      "mcp/servers/save",
      expect.objectContaining({
        id: "srv-1",
        config: expect.objectContaining({ name: "Issue tracker" }),
        access: { allBots: false, botIds: ["bot-2"] },
      }),
    ],
  ]);
});

it("waits for the server list to be read again before deciding the server is gone", async () => {
  const list = deferred<unknown[]>();
  const read = vi.mocked(rpc).getMockImplementation();
  vi.mocked(rpc).mockImplementation(((path: string, ...rest: unknown[]) =>
    path === "mcp/servers/list" ? list.promise : read?.(path as never, ...(rest as []))) as never);
  // A list read before this server was added.
  queryClient.setQueryData(formRead(rpcQuery("mcp/servers/list")).queryKey, []);
  await render();
  expect(back).not.toHaveBeenCalled();
  await act(async () => list.resolve([server]));
  await act(flush);
  expect(back).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Status: Connected");
});

it("stays open when reading the server list again fails", async () => {
  const list = deferred<unknown[]>();
  const read = vi.mocked(rpc).getMockImplementation();
  vi.mocked(rpc).mockImplementation(((path: string, ...rest: unknown[]) =>
    path === "mcp/servers/list" ? list.promise : read?.(path as never, ...(rest as []))) as never);
  queryClient.setQueryData(formRead(rpcQuery("mcp/servers/list")).queryKey, []);
  await render();
  await act(async () => list.reject(new Error("offline")));
  await act(flush);
  expect(back).not.toHaveBeenCalled();
});

it("waits for edited settings to be saved before testing the connection", async () => {
  await render();
  await type("Server URL", "https://other.example.test/mcp");
  await tap("Test connection");
  await act(flush);
  expect(writes()).toEqual([]);
});

it("shows a server the member cannot manage without a way to change it", async () => {
  server = { ...remote, organization: true, manageable: false };
  await render();
  expect(container.textContent).toContain("Status: Connected");
  expect(container.textContent).toContain("https://tracker.example.test/mcp");
  expect(container.querySelectorAll("input")).toHaveLength(0);
  for (const label of ["Test connection", "Advanced", "All bots", "Delete"]) {
    expect(container.textContent).not.toContain(label);
  }
  expect(navigation.options.headerRight).toBeUndefined();
});

it("offers no bot choice for an organization's server its admin manages", async () => {
  server = { ...remote, organization: true, manageable: true, allBots: false };
  savedClients = [
    {
      id: "saved-1",
      name: "Google (Personal)",
      clientId: "cid-1",
      hasSecret: true,
      authorizationServer: "https://accounts.example.test/",
      serverCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
  ];
  await render();
  expect(container.textContent).toContain("Advanced");
  expect(container.textContent).not.toContain("All bots");
  await tap("Advanced: In use");
  // Personal saved OAuth clients are never offered for organization servers.
  expect(container.textContent).not.toContain("Saved OAuth client");
  expect(container.textContent).not.toContain("Google (Personal)");
});

it("lets a personal server pick a saved OAuth client or save a new one for reuse", async () => {
  savedClients = [
    {
      id: "saved-1",
      name: "Google (Personal)",
      clientId: "cid-1",
      hasSecret: true,
      authorizationServer: "https://accounts.example.test/",
      serverCount: 1,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
  ];
  await render();
  await tap("Advanced: In use");
  expect(container.textContent).toContain("Saved OAuth client");
  await tap("Google (Personal)");
  expect(container.querySelector('input[aria-label="OAuth client ID (optional)"]')).toBeNull();
  expect(await save()).toBe(true);
  expect(updates()).toEqual([expect.objectContaining({ oauthClientRefId: "saved-1" })]);
});

it("falls back to a custom OAuth client when the picked saved one is deleted", async () => {
  savedClients = [
    {
      id: "saved-1",
      name: "Google (Personal)",
      clientId: "cid-1",
      hasSecret: true,
      authorizationServer: "https://accounts.example.test/",
      serverCount: 0,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
    {
      id: "saved-2",
      name: "Google (Work)",
      clientId: "cid-2",
      hasSecret: false,
      authorizationServer: null,
      serverCount: 0,
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    },
  ];
  await render();
  await tap("Advanced: In use");
  await tap("Google (Personal)");
  savedClients = savedClients.slice(1);
  await act(async () => queryClient.invalidateQueries());
  await act(flush);
  expect(container.querySelector('input[aria-label="OAuth client ID (optional)"]')).not.toBeNull();
  await type("OAuth client ID (optional)", "cid-custom");
  expect(await save()).toBe(true);
  const [config] = updates();
  expect(config).toMatchObject({ oauthClient: { clientId: "cid-custom" } });
  expect(config?.oauthClientRefId).toBeUndefined();
});

it("creates a saved OAuth client when Save for other servers is enabled", async () => {
  await render();
  await tap("Advanced: In use");
  await type("OAuth client ID (optional)", "cid-work");
  await type("OAuth client secret (optional)", "secret-work");
  const toggle = container.querySelector(
    'input[aria-label="Save for other servers"]',
  ) as HTMLInputElement;
  await act(async () => toggle.click());
  // Save stays disabled until Credential name is provided.
  expect(await save()).toBe(false);
  await type("Credential name", "Google (Work)");
  expect(await save()).toBe(true);
  expect(writes()).toEqual([
    [
      "mcp/servers/update",
      expect.objectContaining({
        id: "srv-1",
        config: expect.objectContaining({
          newOAuthClient: {
            name: "Google (Work)",
            clientId: "cid-work",
            clientSecret: "secret-work",
          },
        }),
      }),
    ],
  ]);
});

it("keeps working against an API without saved OAuth clients", async () => {
  const read = vi.mocked(rpc).getMockImplementation();
  vi.mocked(rpc).mockImplementation(((path: string, ...rest: unknown[]) =>
    path === "mcp/oauthClients/list"
      ? Promise.reject(new Error("Not found"))
      : read?.(path as never, ...(rest as []))) as never);
  await render();
  expect(container.textContent).not.toContain("Could not load MCP servers");
  expect(container.textContent).not.toContain("Retry");
  await tap("Advanced: In use");
  await type("OAuth client ID (optional)", "client-placeholder");
  expect(container.textContent).not.toContain("Save for other servers");
  expect(await save()).toBe(true);
});

it("auto-opens Advanced when a server needs an OAuth client, shows copyable Redirect URI, and links known issuers", async () => {
  server = {
    ...remote,
    headerKeys: [],
    oauthClientId: null,
    oauthAuthorizationServer: "https://accounts.google.com",
    oauthRedirectUri: "https://deploy.example.test/mcp/oauth/callback",
    health: {
      status: "error",
      message: "Incompatible auth server",
      code: MCP_OAUTH_CLIENT_REQUIRED,
      toolCount: null,
      checkedAt: null,
    },
  };
  await render();
  expect(container.textContent).toContain("Redirect URI");
  expect(container.textContent).toContain("https://deploy.example.test/mcp/oauth/callback");
  const copyButton = container.querySelector(
    'button[aria-label="Copy redirect URI"]',
  ) as HTMLButtonElement;
  await act(async () => copyButton.click());
  expect(clipboard.copy).toHaveBeenCalledWith("https://deploy.example.test/mcp/oauth/callback");

  const helpButton = [...container.querySelectorAll("button")].find((item) =>
    item.textContent?.includes("Create Google OAuth client"),
  ) as HTMLButtonElement;
  await act(async () => helpButton.click());
  expect(openExternalUrl).toHaveBeenCalledWith(
    expect.stringContaining("https://console.cloud.google.com/auth/"),
  );
});
