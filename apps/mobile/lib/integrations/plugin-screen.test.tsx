// @vitest-environment ctrl-dom

import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import type { ReactElement, ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PluginRoute from "../../app/(settings)/plugin";
import { queryClient } from "../query/query";

const SOURCE = "https://plugins.example.test/notes";
vi.mock("../spaces/organizations", () => ({
  useOrganizations: () => ({}),
  activeOrganization: () => undefined,
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: () => null,
  SettingsSwitch: () => null,
}));

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  copy: vi.fn(async () => true),
  openExternalUrl: vi.fn(async () => undefined),
  signIn: vi.fn(),
  params: {} as Record<string, string>,
  botId: "",
  focused: true,
  header: undefined as undefined | (() => ReactElement<{ label: string; onPress: () => void }>),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: state.copy }));
vi.mock("../platform/open-url", () => ({
  openExternalUrl: state.openExternalUrl,
  openSignInUrl: vi.fn(),
}));
vi.mock("./mcp-oauth", () => ({
  signInToMcpServer: (...args: unknown[]) => state.signIn(...args),
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-fixture",
  captureApiRequestContext: async (spaceId: string | null = "space-fixture") => ({
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
  rpc: (...call: unknown[]) => state.rpc(...call),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../spaces/organizations", () => ({
  useOrganizations: () => ({ data: undefined }),
  activeOrganization: () => undefined,
}));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../inbox/last-bot", () => ({ loadLastBotId: async () => state.botId }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../appearance/appearance", () => ({
  mobileTokens: () => ({ destructive: "red", success: "green" }),
}));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({ destructive: "red", success: "green" }),
  useThemedStyles: (create: () => unknown) => create(),
}));
vi.mock("../native/native-controls", () => ({ iosAtLeast: () => false }));
vi.mock("../api/roster-signals", () => ({ useLiveStream: () => {} }));
vi.mock("expo-router", () => ({
  useIsFocused: () => state.focused,
  Redirect: () => null,
  useRouter: () => ({ navigate: vi.fn() }),
  useLocalSearchParams: () => state.params,
  useNavigation: () => ({
    setOptions: (options: { headerRight?: typeof state.header }) => {
      state.header = options.headerRight;
    },
  }),
  useFocusEffect: (effect: () => undefined | (() => void)) => {
    useEffect(() => {
      if (state.focused) return effect();
    }, [effect, state.focused]);
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/row-menu", () => ({
  RowMenu: ({
    actions,
    onAction,
  }: {
    actions: { id: string; title: string }[];
    onAction: (id: string) => void;
  }) =>
    actions.map(({ id, title }) => (
      <button type="button" key={id} onClick={() => onAction(id)}>
        {title}
      </button>
    )),
}));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../components/integrations/plugin-icon", () => ({ PluginIcon: () => null }));
vi.mock("../../components/integrations/skill-symbol", () => ({ SkillSymbol: () => null }));
vi.mock("../../components/settings/space-availability", () => ({
  reachesOtherSpaces: () => false,
  SpaceAvailabilityPicker: () => null,
  useOwnSpaces: () => [],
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
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    ScrollView: View,
    Pressable: ({
      children,
      onPress,
      accessibilityLabel,
      accessibilityRole,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
      accessibilityRole?: string;
    }) => (
      <button
        type="button"
        aria-label={accessibilityLabel}
        data-role={accessibilityRole}
        onClick={onPress}
      >
        {children}
      </button>
    ),
    TextInput: ({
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
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    ActivityIndicator: () => <span role="status" />,
    StyleSheet: { create: (styles: unknown) => styles },
    Alert: { alert: vi.fn() },
    Linking: { openURL: vi.fn() },
    Platform: {
      OS: "ios",
      select: <T,>(values: { ios?: T; default?: T }) => values.ios ?? values.default,
    },
  };
});

const preview = {
  format: "agent-plugins",
  name: "Notes",
  version: null,
  description: "Keeps notes",
  author: null,
  homepage: null,
  repository: null,
  license: null,
  keywords: [],
  resolvedSha: "a".repeat(40),
  digest: `sha256:${"b".repeat(64)}`,
  skills: [],
  mcpServers: [
    {
      name: "notes",
      transport: "streamable_http",
      endpoint: "https://notes.example.test/mcp",
      staticHeaderKeys: [],
    },
  ],
  skipped: [],
};
const install = { id: "install-1", kind: "plugin", name: "Notes", source: SOURCE, config: preview };
const server = {
  id: "server-1",
  installId: "install-1",
  slug: "notes-1",
  name: "Notes: notes",
  description: "",
  transport: "streamable_http",
  endpoint: "https://notes.example.test/mcp",
  headerKeys: [],
  enabled: true,
  verbatimResults: false,
  oauthStatus: "none",
  oauthClientId: null,
  health: { status: "ok", message: null, toolCount: 1, checkedAt: null },
};

/** What the server answers; a test swaps one answer to make a save or a later read fail. */
let answers: Record<string, () => Promise<unknown>>;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient.clear();
  state.params = { source: SOURCE, installedSource: SOURCE, name: "Notes" };
  state.botId = "";
  state.focused = true;
  state.header = undefined;
  answers = {
    "capabilities/list": async () => [],
    "mcp/servers/list": async () => [],
    "mcp/assignments/list": async () => [],
    "capabilities/pluginPreview": async () => preview,
  };
  state.rpc.mockReset().mockImplementation((proc: string) => answers[proc]?.());
  state.copy.mockClear();
  state.openExternalUrl.mockClear();
  state.signIn.mockReset().mockResolvedValue("connected");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function settle() {
  await act(flush);
  await act(flush);
}
async function render() {
  await act(async () => root.render(<PluginRoute />));
  await settle();
}
async function refocus() {
  state.focused = false;
  await render();
  state.focused = true;
  await render();
}
const headerLabel = () => state.header?.().props.label;
async function pressHeader() {
  await act(async () => state.header?.().props.onPress());
  await settle();
}
async function press(label: string) {
  const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button?.click());
  await settle();
}

/** What every write carries: the server, session and space its save was started in. */
const pinned = {
  requestContext: {
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space-fixture" },
  },
};

it("keeps an install that succeeded when the reload after it fails", async () => {
  await render();
  expect(headerLabel()).toBe("Connect");
  answers["capabilities/install"] = async () => install;
  answers["capabilities/list"] = () => Promise.reject(new Error());
  await pressHeader();
  expect(state.rpc).toHaveBeenCalledWith(
    "capabilities/install",
    expect.objectContaining({ kind: "plugin", source: SOURCE, pluginParts: ["connector"] }),
    pinned,
  );
  expect(container.textContent).toContain("Could not load plugin");
  expect(container.textContent).not.toContain("Could not install plugin");

  answers["capabilities/list"] = async () => [install];
  answers["mcp/servers/list"] = async () => [server];
  await refocus();
  expect(headerLabel()).toBe("Remove");
  expect(container.textContent).not.toContain("Could not load plugin");
});

it("reports an install that failed", async () => {
  await render();
  answers["capabilities/install"] = () => Promise.reject(new Error());
  await pressHeader();
  expect(container.textContent).toContain("Could not install plugin");
  expect(headerLabel()).toBe("Connect");
});

it("keeps a connector enabled for the bot when the reload after it fails", async () => {
  state.botId = "bot-1";
  answers["capabilities/list"] = async () => [install];
  answers["mcp/servers/list"] = async () => [server];
  await render();
  answers["mcp/assignments/approve"] = async () => ({});
  answers["mcp/servers/list"] = () => Promise.reject(new Error());
  await press("Use in this bot");
  expect(state.rpc).toHaveBeenCalledWith(
    "mcp/assignments/approve",
    { botId: "bot-1", serverId: "server-1" },
    pinned,
  );
  expect(container.textContent).toContain("Could not load plugin");
  expect(container.textContent).not.toContain("Could not enable tools");

  answers["mcp/servers/list"] = async () => [server];
  answers["mcp/assignments/list"] = async () => [{ serverId: "server-1" }];
  await refocus();
  expect(container.textContent).toContain("In this bot");
  expect(container.textContent).not.toContain("Could not load plugin");
});

it("shows the preview again after a failed read and Retry", async () => {
  answers["capabilities/pluginPreview"] = () => Promise.reject(new Error());
  await render();
  expect(container.textContent).toContain("Could not preview plugin");
  answers["capabilities/pluginPreview"] = async () => preview;
  await press("Retry");
  expect(container.textContent).not.toContain("Could not preview plugin");
  expect(container.textContent).toContain("https://notes.example.test/mcp");
});

it("reads the preview again on a later visit", async () => {
  await render();
  expect(container.textContent).toContain("https://notes.example.test/mcp");
  await act(async () => root.render(null));

  answers["capabilities/pluginPreview"] = async () => ({
    ...preview,
    mcpServers: [{ ...preview.mcpServers[0], endpoint: "https://moved.example.test/mcp" }],
  });
  await render();
  expect(container.textContent).toContain("https://moved.example.test/mcp");
});

it("clears a failed connect when Retry reads the preview again", async () => {
  state.params = { ...state.params, managedConnectorId: "test", managedSlug: "notes" };
  answers["connections/catalog"] = async () => [
    { connectorId: "test", slug: "notes", name: "Notes", logo: null, connected: false },
  ];
  answers["connections/list"] = async () => [];
  answers["capabilities/pluginPreview"] = () => Promise.reject(new Error());
  answers["connections/begin"] = () => Promise.reject(new Error());
  await render();
  await pressHeader();
  expect(container.textContent).toContain("Could not connect");
  answers["capabilities/pluginPreview"] = async () => preview;
  await press("Retry");
  expect(container.textContent).not.toContain("Could not connect");
});

it("shows inline OAuth client setup when a manageable server needs a client, copies redirect URI, saves and signs in", async () => {
  const googlePreview = {
    ...preview,
    mcpServers: [
      {
        ...preview.mcpServers[0],
        oauthClientRequired: true,
        oauthAuthorizationServer: "https://accounts.google.com",
      },
    ],
  };
  const needsClient = {
    ...server,
    oauthRedirectUri: "https://deploy.example.test/mcp/oauth/callback",
    health: {
      status: "error",
      message: "Incompatible auth server",
      code: MCP_OAUTH_CLIENT_REQUIRED,
      toolCount: null,
      checkedAt: null,
    },
  };
  answers["capabilities/list"] = async () => [{ ...install, config: googlePreview }];
  answers["mcp/servers/list"] = async () => [needsClient];
  answers["mcp/servers/update"] = async () => ({ ...needsClient, oauthClientId: "g-id" });
  await render();

  expect(container.textContent).toContain("https://deploy.example.test/mcp/oauth/callback");
  const copyButton = container.querySelector(
    'button[aria-label="Copy redirect URI"]',
  ) as HTMLButtonElement;
  await act(async () => copyButton.click());
  expect(state.copy).toHaveBeenCalledWith("https://deploy.example.test/mcp/oauth/callback");

  await press("Personal client");
  expect(state.openExternalUrl).toHaveBeenCalledWith(
    expect.stringContaining("https://console.cloud.google.com/auth/overview/personal"),
  );
  await press("Multi-account client");
  expect(state.openExternalUrl).toHaveBeenCalledWith(
    expect.stringContaining("https://console.cloud.google.com/auth/clients/create"),
  );

  const type = async (label: string, value: string) => {
    const input = container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  await type("Client ID", "g-id");
  await type("Client secret", "g-secret");
  await press("Save and sign in");

  expect(state.rpc).toHaveBeenCalledWith(
    "mcp/servers/update",
    expect.objectContaining({
      id: "server-1",
      config: expect.objectContaining({
        oauthClient: {
          clientId: "g-id",
          clientSecret: "g-secret",
        },
      }),
    }),
    pinned,
  );
  expect(state.signIn).toHaveBeenCalledWith(
    expect.any(Function),
    "server-1",
    needsClient.endpoint,
    expect.any(AbortSignal),
    undefined,
    undefined,
  );
});

it("hides inline OAuth setup when the server is not manageable and opens it on MCP_OAUTH_CLIENT_REQUIRED", async () => {
  answers["capabilities/list"] = async () => [install];
  answers["mcp/servers/list"] = async () => [
    {
      ...server,
      organization: true,
      manageable: false,
      health: { status: "error", code: MCP_OAUTH_CLIENT_REQUIRED, message: "missing" },
    },
  ];
  await render();
  expect(container.querySelector('input[aria-label="Client ID"]')).toBeNull();

  answers["mcp/servers/list"] = async () => [
    { ...server, health: { status: "unknown", message: null, code: null } },
  ];
  state.signIn.mockRejectedValueOnce(
    Object.assign(new Error("missing client"), { code: MCP_OAUTH_CLIENT_REQUIRED }),
  );
  await act(async () => root.unmount());
  queryClient.clear();
  root = createRoot(container);
  await render();
  await press("Sign in");
  expect(container.querySelector('input[aria-label="Client ID"]')).not.toBeNull();
});
