// @vitest-environment jsdom
import type { CapabilityInstall, McpServer } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED } from "@rakazo/contracts";
import { mcpOAuthIssuerHint } from "@rakazo/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/spaces/organizations", () => ({
  useOrganizations: () => ({ organizations: [], activeOrganizationId: null }),
}));

const api = vi.hoisted(() => ({
  preview: vi.fn(),
  install: vi.fn(),
  parts: vi.fn(),
  update: vi.fn(),
  approve: vi.fn(),
  connect: vi.fn(),
  skills: vi.fn(),
  skill: vi.fn(),
  favicon: vi.fn(),
}));
// One space, so no "Available in" choice appears.
vi.mock("./space-availability", () => ({
  AvailabilityControl: () => null,
  AvailabilityLabel: () => null,
  reachesOtherSpaces: () => false,
  useOwnSpaces: () => [],
}));

vi.mock("../../lib/query/rpc", () => {
  const client = {
    capabilities: { pluginPreview: api.preview, install: api.install, pluginParts: api.parts },
    mcp: { servers: { update: api.update }, assignments: { approve: api.approve } },
    agentSkills: { list: api.skills, get: api.skill },
  };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("../../lib/integrations/mcp-connect", () => ({
  connectMcpOauth: api.connect,
  mcpOAuthRedirectUri: () => "https://rakazo.test/mcp/oauth/callback",
}));
vi.mock("@rakazo/chat-ui/web", () => ({
  useLinkFavicon: (site: string) => {
    api.favicon(site);
    return { icon: null, unusable: () => undefined };
  },
}));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: parts }, ...values),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, other }: { value: number; other: string }) => other.replace("#", `${value}`),
}));
vi.mock("@rakazo/ui-web", () => {
  const Container = ({ children, summary }: { children?: ReactNode; summary?: ReactNode }) => (
    <div>
      {summary}
      {children}
    </div>
  );
  return {
    Disclosure: Container,
    Field: Container,
    FieldLabel: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
      <label htmlFor={htmlFor}>{children}</label>
    ),
    FieldDescription: Container,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Spinner: () => <span role="status" />,
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
    useCopyText: () => [false, vi.fn(), false],
  };
});

import { ConnectorDetail } from "../../pages/plugins/connector-detail";
import type { TileContext } from "../../pages/plugins/parts";
import { CatalogTile, ConnectorIcon } from "../../pages/plugins/parts";
import type { PluginConnections } from "../../pages/plugins/use-plugin-connections";
import { PluginDetail, PluginLogo, PluginRow } from "./plugin-marketplace";

const source = "https://github.com/example/notes";
const preview = {
  format: "agent-plugins" as const,
  name: "notes",
  version: "1.0.0",
  description: "Daily planning",
  author: null,
  homepage: null,
  repository: null,
  license: null,
  keywords: [],
  resolvedSha: "a".repeat(40),
  pinnedSource: `${source}@${"a".repeat(40)}`,
  digest: `sha256:${"b".repeat(64)}`,
  skills: Array.from({ length: 7 }, (_, i) => ({ name: `skill-${i}`, description: "Write" })),
  mcpServers: [
    {
      name: "notes-mcp",
      transport: "streamable_http" as const,
      endpoint: "https://notes.example.test/mcp",
      staticHeaderKeys: [],
    },
  ],
  skipped: [],
};
const install = {
  id: "plugin-1",
  kind: "plugin",
  name: "notes",
  source,
  version: preview.resolvedSha,
  digest: preview.digest,
  secretConfigured: false,
  config: preview,
  createdAt: "",
} as CapabilityInstall;
const server = {
  id: "server-1",
  installId: install.id,
  name: "notes: notes-mcp",
  endpoint: "https://notes.example.test/mcp",
  enabled: true,
  oauthStatus: "none",
  health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
} as McpServer;

const ok = { status: "ok", message: null, toolCount: 1, checkedAt: null } as const;
const failed = { status: "error", message: "HTTP 500", toolCount: null, checkedAt: null } as const;

let client: QueryClient;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onChanged = vi.fn();
const onBack = vi.fn();
function button(name: string) {
  const found = [...container.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === name,
  );
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}
function typeInput(placeholderOrLabel: string, value: string) {
  const label = [...container.querySelectorAll("label")].find((node) =>
    node.textContent?.includes(placeholderOrLabel),
  );
  const forId = label?.getAttribute("for");
  const input = (
    forId ? document.getElementById(forId) : container.querySelector("input")
  ) as HTMLInputElement | null;
  if (!input) throw new Error(`Missing input for ${placeholderOrLabel}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
const click = (name: string) =>
  act(async () => {
    button(name).click();
  });
async function render(
  props: { install?: CapabilityInstall; servers?: McpServer[]; pasted?: string } = {},
) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <PluginDetail
          selection={{
            source: props.pasted ?? source,
            installedSource: props.pasted ?? source,
            name: "Notes",
          }}
          installs={props.install ? [props.install] : []}
          servers={props.servers ?? []}
          assigned={new Set()}
          activeBotId="bot-1"
          onBack={onBack}
          onChanged={onChanged}
        />
      </QueryClientProvider>,
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.preview.mockResolvedValue(preview);
  api.update.mockResolvedValue({});
  onChanged.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("plugin detail", () => {
  it("previews what a plugin adds and confirms the previewed digest", async () => {
    await render();
    expect(api.preview).toHaveBeenCalledWith({ source });
    expect(container.textContent).toContain("https://notes.example.test/mcp");
    expect(container.textContent).toContain("skill-4");
    expect(container.textContent).not.toContain("skill-5");
    await click("2 more");
    expect(container.textContent).toContain("skill-6");
    await click("Connect");
    expect(api.install).toHaveBeenCalledWith({
      kind: "plugin",
      name: "notes",
      source: preview.pinnedSource,
      pluginDigest: preview.digest,
      config: {},
      pluginParts: ["connector"],
    });
    expect(onChanged).toHaveBeenCalled();
    expect(api.approve).not.toHaveBeenCalled();
  });

  it("lets a member install a personal copy from the catalog when the organization has one", async () => {
    await render({ install: { ...install, organization: true, manageable: false } });
    await click("Connect");
    expect(api.install).toHaveBeenCalledWith(expect.objectContaining({ kind: "plugin" }));
    expect(api.install.mock.calls[0]?.[0]).not.toHaveProperty("organization");
  });

  it("shows a rejected install without claiming it was added", async () => {
    api.install.mockRejectedValue(new Error("Plugin content changed"));
    await render();
    await click("Connect");
    expect(container.querySelector("[role=alert]")?.textContent).toContain(
      "Plugin content changed",
    );
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("signs in and enables an installed plugin's connector for the bot", async () => {
    api.connect.mockResolvedValue("cancelled");
    await render({ install, servers: [server] });
    expect(api.preview).not.toHaveBeenCalled();
    expect(container.textContent).toContain("notes-mcp");
    await click("Sign in");
    expect(api.connect).toHaveBeenCalledWith(server.id);
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Sign-in cancelled");
    await click("Use in this bot");
    expect(api.approve).toHaveBeenCalledWith({ botId: "bot-1", serverId: server.id });
  });

  it("offers the shared troubleshooting guide for a documented sign-in error", async () => {
    api.connect.mockRejectedValue(
      Object.assign(new Error("Sign-in configuration mismatch"), {
        code: "MCP_OAUTH_REDIRECT_MISMATCH",
      }),
    );
    await render({ install, servers: [server] });
    await click("Sign in");
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.querySelector("a")?.getAttribute("href")).toBe(
      "https://rakazo.com/docs/troubleshooting/#mcp-oauth-redirect-mismatch",
    );
    api.connect.mockRejectedValue(new Error("Could not sign in"));
    await click("Sign in");
    expect(container.querySelector('[role="alert"] a')).toBeNull();
  });

  it("removes the connector only after confirmation and keeps the skills", async () => {
    await render({ install, servers: [server] });
    await click("Remove");
    expect(api.parts).not.toHaveBeenCalled();
    await click("Confirm removal");
    expect(api.parts).toHaveBeenCalledWith({ id: install.id, parts: ["skills"] });
  });

  it("adds skills on their own, next to a connector", async () => {
    await render();
    await click("Add skills");
    expect(api.install).toHaveBeenCalledWith(expect.objectContaining({ pluginParts: ["skills"] }));
    expect(onChanged).toHaveBeenCalled();
  });

  it("adds a skill pack with one action and names parts it could not add", async () => {
    api.preview.mockResolvedValue({
      ...preview,
      mcpServers: [],
      skipped: [{ kind: "editor_only", name: "hooks/", reason: "Runs only inside an editor" }],
    });
    await render();
    expect(() => button("Add skills")).toThrow();
    expect(container.textContent).toContain("Not added: hooks/");
    await click("Add");
    expect(api.install).toHaveBeenCalledWith(expect.objectContaining({ pluginParts: ["skills"] }));
  });

  it("says why a skill repeating a built-in one was not added", async () => {
    api.preview.mockResolvedValue({
      ...preview,
      skipped: [{ kind: "editor_only", name: "hooks/", reason: "Runs only inside an editor" }],
      builtinNames: ["interrogate"],
    });
    await render();
    expect(container.textContent).toContain(
      "Not added: hooks/, interrogate (same name as a built-in skill)",
    );
  });

  it("connects the managed app of the same brand instead of the plugin's connector", async () => {
    const onConnect = vi.fn();
    await act(async () =>
      root.render(
        <PluginDetail
          selection={{ source, installedSource: source, name: "Notes" }}
          installs={[]}
          servers={[]}
          assigned={new Set()}
          managed={{
            name: "Notes",
            logo: null,
            connected: false,
            connecting: false,
            onConnect,
            onManage: vi.fn(),
          }}
          onBack={onBack}
          onChanged={onChanged}
        />,
      ),
    );
    await click("Connect");
    expect(onConnect).toHaveBeenCalled();
    expect(api.install).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("https://notes.example.test/mcp");
  });

  it("opens an installed plugin skill's saved instructions", async () => {
    api.skills.mockResolvedValue([
      {
        id: "skill-db-1",
        installId: install.id,
        name: "skill-1",
        source: "plugin",
        description: "",
        readOnly: true,
      },
    ]);
    api.skill.mockResolvedValue({ content: "Follow the plugin steps." });
    await render({ install, servers: [server] });
    await click("skill-1Write");
    expect(api.skill).toHaveBeenCalledWith({ skillId: "skill-db-1" });
    expect(container.querySelector('[data-testid="plugin-skill-recipe"]')?.textContent).toBe(
      "Follow the plugin steps.",
    );
  });

  it("recognizes an install saved under the normalized form of a pasted URL", async () => {
    api.preview.mockResolvedValue({ ...preview, installedSource: source });
    await render({ install, servers: [server], pasted: `${source}.git` });
    expect(button("Remove")).toBeTruthy();
    expect(container.textContent).toContain("notes-mcp");
  });

  it("reports connectors that answer as connected", async () => {
    await render({
      install,
      servers: [{ ...server, health: { ...server.health, status: "ok" } }],
    });
    expect(container.querySelector('[aria-label="Connected"]')).not.toBeNull();
    expect(() => button("Sign in")).toThrow();
  });

  it.each([
    ["signed in", { oauthStatus: "connected" }, true, []],
    ["signed in with a failed check", { oauthStatus: "connected", health: failed }, false, []],
    ["never signed in with a failed check", { health: failed }, false, ["Sign in"]],
    ["disabled", { oauthStatus: "connected", enabled: false }, false, []],
    [
      "signed out after an ok check",
      { oauthStatus: "reconnect", health: ok },
      false,
      ["Reconnect"],
    ],
  ] as const)(
    "marks a connector %s the way Your apps does",
    async (_, change, connected, actions) => {
      await render({ install, servers: [{ ...server, ...change }] });
      expect(container.querySelector('[aria-label="Connected"]') !== null).toBe(connected);
      const signIn = [...container.querySelectorAll("button")]
        .map((node) => node.textContent?.trim())
        .filter((text) => text === "Sign in" || text === "Reconnect");
      expect(signIn).toEqual(actions);
    },
  );
});

describe("integration fallback icons", () => {
  it.each([
    ["🦞 OpenClaw", "🦞", "🦞"],
    ["𠮷野", "𠮷", "𠮷"],
    ["中文", "中", "中"],
    ["notes", "N", "n"],
    ["", "", ""],
  ])("preserves the first code point of %s", async (name, pluginInitial, connectorInitial) => {
    const item = {
      connectorId: "test",
      slug: "test",
      name,
      logo: null,
      connected: false,
      noAuth: false,
    };
    const state = {
      connections: [],
      pending: null,
      tools: [],
      labelDrafts: {},
    } as unknown as PluginConnections;
    await act(async () =>
      root.render(
        <>
          <section data-icon="plugin">
            <PluginLogo name={name} />
          </section>
          <section data-icon="connector">
            <ConnectorIcon name={name} />
          </section>
          <ConnectorDetail item={item} state={state} onBack={() => undefined} />
        </>,
      ),
    );
    expect(container.querySelector('[data-icon="plugin"]')?.textContent).toBe(pluginInitial);
    expect(container.querySelector('[data-icon="connector"]')?.textContent).toBe(connectorInitial);
    expect(
      container.querySelector('[data-testid="connection-detail"] .place-items-center')?.textContent,
    ).toBe(connectorInitial);
  });

  it("keeps explicit image logos instead of initials", async () => {
    const logo = "https://example.test/logo.png";
    const item = {
      connectorId: "test",
      slug: "test",
      name: "🦞 OpenClaw",
      logo,
      connected: false,
      noAuth: false,
    };
    const state = {
      connections: [],
      pending: null,
      tools: [],
      labelDrafts: {},
    } as unknown as PluginConnections;
    await act(async () =>
      root.render(
        <>
          <PluginLogo name={item.name} logo={logo} />
          <ConnectorIcon name={item.name} logo={logo} />
          <ConnectorDetail item={item} state={state} onBack={() => undefined} />
        </>,
      ),
    );
    expect(
      [...container.querySelectorAll("img")].map((image) => image.getAttribute("src")),
    ).toEqual([logo, logo, logo]);
  });

  it("waits for catalog icons to enter view before requesting artwork or a favicon", async () => {
    let onIntersection!: IntersectionObserverCallback;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = disconnect;

        constructor(callback: IntersectionObserverCallback) {
          onIntersection = callback;
        }
      },
    );
    const connectorLogo = "https://example.test/connector.png";
    const pluginLogo = "https://example.test/plugin.png";
    const site = "https://plugin.example.test";
    try {
      await act(async () =>
        root.render(
          <>
            <ConnectorIcon name="Connector" logo={connectorLogo} />
            <PluginRow
              name="Plugin"
              logo={pluginLogo}
              description=""
              installed={false}
              onOpen={vi.fn()}
            />
            <PluginRow
              name="Fallback"
              site={site}
              description=""
              installed={false}
              onOpen={vi.fn()}
            />
          </>,
        ),
      );
      const [connector, plugin, fallback] = [...container.querySelectorAll(".place-items-center")];
      if (!connector || !plugin || !fallback) throw new Error("Missing catalog icon placeholders");
      expect(container.querySelectorAll("img")).toHaveLength(0);
      expect(api.favicon).not.toHaveBeenCalledWith(site);
      const intersect = async (target: Element, isIntersecting: boolean) =>
        act(async () =>
          onIntersection(
            [{ target, isIntersecting } as IntersectionObserverEntry],
            {} as IntersectionObserver,
          ),
        );
      await intersect(connector, true);
      await intersect(plugin, false);
      expect([...container.querySelectorAll("img")].map((image) => image.src)).toEqual([
        connectorLogo,
      ]);
      await intersect(plugin, true);
      expect([...container.querySelectorAll("img")].map((image) => image.src)).toEqual([
        connectorLogo,
        pluginLogo,
      ]);
      expect(api.favicon).not.toHaveBeenCalledWith(site);
      await intersect(fallback, true);
      expect(api.favicon).toHaveBeenCalledWith(site);
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("names each Added button after its standalone plugin without changing the visible text", async () => {
    await act(async () =>
      root.render(
        <>
          <PluginRow name="Notes Board" description="" installed onOpen={vi.fn()} />
          <PluginRow name="Checklist Pack" description="" installed onOpen={vi.fn()} />
          <PluginRow name="Task Cards" description="" installed={false} onOpen={vi.fn()} />
        </>,
      ),
    );
    const actions = [
      ...container.querySelectorAll('[data-testid="plugin-row"] > button:last-child'),
    ];
    expect(actions.map((node) => node.getAttribute("aria-label"))).toEqual([
      "Added: Notes Board",
      "Added: Checklist Pack",
      "Add Task Cards",
    ]);
    expect(actions.map((node) => node.textContent)).toEqual(["Added", "Added", "Add"]);
  });

  it("names each Add button after its app and hides the decorative initial", async () => {
    const item = { connectorId: "gm", slug: "gmail", name: "Gmail" } as never;
    const context = {
      connections: { connections: [], itemConnected: () => false, pending: null, connect: vi.fn() },
      pluginForApp: new Map(),
      onOpenApp: vi.fn(),
      onOpenDetail: vi.fn(),
    } as unknown as TileContext;
    await act(async () =>
      root.render(
        <>
          <PluginRow name="Slack" description="" installed={false} onOpen={() => undefined} />
          <CatalogTile item={item} label="Gmail" context={context} />
        </>,
      ),
    );
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.map((node) => node.getAttribute("aria-label"))).toEqual([
      null,
      "Add Slack",
      "Add Gmail",
    ]);
    expect(buttons.slice(1).map((node) => node.textContent)).toEqual(["Add", "Add"]);
    const initials = [...container.querySelectorAll(".place-items-center")];
    expect(initials).toHaveLength(2);
    for (const initial of initials) expect(initial.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("plugin detail inline OAuth client setup", () => {
  const remoteBase = {
    ...server,
    slug: "notes-mcp",
    description: "",
    transport: "streamable_http" as const,
    headerKeys: [] as string[],
    oauthClientId: null,
    verbatimResults: false,
  } as McpServer;

  const googleInstall = {
    ...install,
    config: {
      ...preview,
      mcpServers: [
        {
          ...preview.mcpServers[0],
          oauthClientRequired: true,
          oauthAuthorizationServer: "https://accounts.google.com",
        },
      ],
    },
  } as CapabilityInstall;

  it("renders inline OAuth client setup on needs_client and saves credentials before signing in", async () => {
    const needsClient = {
      ...remoteBase,
      health: {
        status: "error",
        message: "No DCR",
        code: MCP_OAUTH_CLIENT_REQUIRED,
        toolCount: null,
        checkedAt: null,
      },
    } as McpServer;
    api.connect.mockResolvedValue("connected");
    await render({ install: googleInstall, servers: [needsClient] });

    const redirectInput = container.querySelector("input[readonly]") as HTMLInputElement | null;
    expect(redirectInput?.value).toBe("https://rakazo.test/mcp/oauth/callback");
    const helpLink = Array.from(container.querySelectorAll("a")).find((node) =>
      node.textContent?.includes("Create Google OAuth client"),
    );
    expect(helpLink?.getAttribute("href")).toBe(
      mcpOAuthIssuerHint("https://accounts.google.com")?.helpUrl,
    );

    await act(async () => {
      typeInput("OAuth client ID", "google-client-1");
      typeInput("OAuth client secret", "google-secret-1");
    });
    await click("Save and sign in");

    expect(api.update).toHaveBeenCalledWith({
      id: needsClient.id,
      config: expect.objectContaining({
        oauthClient: { clientId: "google-client-1", clientSecret: "google-secret-1" },
      }),
    });
    await vi.waitFor(() => expect(api.connect).toHaveBeenCalledWith(needsClient.id, undefined));
    expect(onChanged).toHaveBeenCalled();
  });

  it("hides inline OAuth client setup when server is not manageable", async () => {
    const needsClient = {
      ...remoteBase,
      manageable: false,
      health: {
        status: "error",
        message: "No DCR",
        code: MCP_OAUTH_CLIENT_REQUIRED,
        toolCount: null,
        checkedAt: null,
      },
    } as McpServer;
    await render({ install: googleInstall, servers: [needsClient] });

    expect(container.textContent).not.toContain("Save and sign in");
    expect(container.querySelector("input[readonly]")).toBeNull();
  });

  it("opens inline setup without an error banner when Sign in returns MCP_OAUTH_CLIENT_REQUIRED", async () => {
    api.connect.mockRejectedValueOnce(
      Object.assign(new Error("Dynamic registration unsupported"), {
        code: MCP_OAUTH_CLIENT_REQUIRED,
      }),
    );
    await render({ install: googleInstall, servers: [remoteBase] });

    await click("Sign in");

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("Save and sign in");
  });

  it("offers an OAuth client button to edit saved credentials before connected", async () => {
    const configured = {
      ...remoteBase,
      oauthClientId: "saved-client-id",
    } as McpServer;
    await render({ install: googleInstall, servers: [configured] });

    expect(container.textContent).not.toContain("Save and sign in");
    await click("OAuth client");
    expect(container.textContent).toContain("Save and sign in");
    await click("Cancel");
    expect(container.textContent).not.toContain("Save and sign in");
  });
});
