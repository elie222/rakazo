import type { AdapterContext, ManagedConnectorProvider } from "@rakazo/adapter-kit";
import type { ConnectionCatalogItem, McpSourcePreset, MessageBlock } from "@rakazo/contracts";
import { MCP_PRESET_CONNECTOR_ID, mcpSourcePresetsFor } from "@rakazo/core";
import type * as db from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectApp } from "./connect-app.js";

const stored = vi.hoisted(
  () => [] as { blocks: MessageBlock[]; clientNonce: string; runId: string }[],
);
vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof db>()),
  createThreadMessageInTransaction: vi.fn(async (_tx, input) => {
    stored.push(input);
    return { id: "card" };
  }),
  appendEventInTransaction: vi.fn(async () => ({ seq: 1, firstResponse: true })),
}));
const entry: ConnectionCatalogItem = {
  connectorId: "fake",
  slug: "gmail",
  name: "Gmail",
  logo: null,
  connected: false,
  noAuth: false,
};
function fixture(items = [entry]) {
  const tx = {
    spacePolicy: { findUnique: async () => null },
    $queryRaw: vi.fn(async () => []),
    message: {
      findMany: vi.fn(async ({ where }: { where: { runId: string } }) =>
        stored.filter((message) => message.runId === where.runId),
      ),
      findFirst: vi.fn(
        async ({ where }: { where: { clientNonce: string } }) =>
          stored.find((message) => message.clientNonce === where.clientNonce) ?? null,
      ),
    },
  };
  const deps = {
    prisma: {
      spacePolicy: { findUnique: async () => null },
      $transaction: vi.fn(async (fn) => fn(tx)),
    },
    events: { notify: vi.fn() },
  } as unknown as Parameters<typeof connectApp>[0];
  const catalog = vi.fn(async () => items);
  const providers = [
    { describe: () => ({ id: items[0]?.connectorId }), catalog },
  ] as unknown as ManagedConnectorProvider[];
  const context = {
    spaceId: "space",
    userId: "user",
    botId: "bot",
    operationId: "test",
    traceId: "test",
    signal: new AbortController().signal,
  } as AdapterContext;
  const target = { id: "run", spaceId: "space", botId: "bot", threadId: "chat" };
  return {
    deps,
    providers,
    context,
    target,
    catalog,
    call: (app: unknown = "Gmail", effect = "effect") =>
      connectApp(deps, providers, context, target, app, effect),
  };
}
beforeEach(() => {
  stored.length = 0;
  vi.clearAllMocks();
});
describe("connect_app execution", () => {
  it("uses only catalog fields and actor context", async () => {
    const f = fixture();
    await f.call("GMAIL");
    expect(stored).toEqual([
      {
        threadId: "chat",
        botId: "bot",
        runId: "run",
        role: "bot",
        blocks: [
          {
            kind: "app_connect",
            connectorId: "fake",
            provider: "gmail",
            name: "Gmail",
            description: "Search, read, draft, and send email.",
            logo: null,
            status: "pending",
          },
        ],
        clientNonce: "connect-app:effect",
      },
    ]);
    expect(f.catalog).toHaveBeenCalledWith(f.context, "GMAIL");
    expect(f.deps.events.notify).toHaveBeenCalledWith("chat", 1, "run");
    expect(f.deps.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 20_000,
    });
  });
  it("does not accept model card objects or unknown apps", async () => {
    const f = fixture();
    await f.call({ app: "Gmail", name: "untrusted", logo: "untrusted" });
    expect(await f.call("unavailable")).toHaveProperty("error");
    expect(stored).toHaveLength(0);
  });
  it("dedupes replay even after the original card connects", async () => {
    const f = fixture();
    await f.call();
    stored[0]!.blocks = stored[0]!.blocks.map(
      (block) => ({ ...block, status: "connected" }) as MessageBlock,
    );
    await f.call();
    expect(stored).toHaveLength(1);
  });
  it("reuses a pending card from a different effect", async () => {
    const f = fixture();
    await f.call();
    await f.call("gmail", "another-effect");
    expect(stored).toHaveLength(1);
  });

  it("shows a new card for a later request by the same member and bot", async () => {
    const f = fixture();
    await f.call();
    await connectApp(
      f.deps,
      f.providers,
      f.context,
      { ...f.target, id: "later-run" },
      "Gmail",
      "other-effect",
    );
    expect(stored.map((message) => message.runId)).toEqual(["run", "later-run"]);
  });
});

it("falls back to the catalog when search does not recognize a featured alias", async () => {
  const f = fixture();
  f.catalog.mockImplementation(async (_context?: unknown, query?: string) =>
    query ? [] : [{ ...entry, slug: "googlecalendar", name: "Google Calendar" }],
  );
  await f.call("gcal");
  expect(stored[0]?.blocks[0]).toMatchObject({
    provider: "googlecalendar",
    name: "Google Calendar",
  });
});

it("does not start a personal sign-in for a working organization-only connection", async () => {
  const f = fixture();
  Object.assign(f.context, {
    connectedConnections: [
      {
        id: "shared",
        organizationId: "org",
        connectorId: "fake",
        externalId: "gmail",
        providerRef: "work",
      },
    ],
  });
  expect(await f.call()).toMatchObject({ status: "connected", accessVerified: false });
  expect(stored).toHaveLength(0);
});

it("offers another account through the provider already in use", async () => {
  const f = fixture();
  const providers = [
    { describe: () => ({ id: "fake" }), catalog: async () => [entry] },
    {
      describe: () => ({ id: "other" }),
      catalog: async () => [{ ...entry, connectorId: "other", connected: true }],
    },
  ] as unknown as ManagedConnectorProvider[];
  const result = await connectApp(f.deps, providers, f.context, f.target, "Gmail", "effect");
  expect(result).toMatchObject({ status: "pending" });
  expect(stored[0]?.blocks[0]).toMatchObject({ connectorId: "other", status: "pending" });
});

describe("connected apps that need reconnecting", () => {
  it.each([false, true])("handles provider reconnect requirement %s", async (reconnect) => {
    const f = fixture([{ ...entry, connected: true }]);
    const needsReconnect = vi.fn(async () => reconnect);
    f.providers[0]!.needsReconnect = needsReconnect;
    const result = await f.call();
    expect(result.status).toBe("pending");
    expect(result.message?.includes("must reconnect")).toBe(reconnect);
    expect(needsReconnect).toHaveBeenCalledWith(f.context, entry.slug);
    expect(stored[0]?.blocks[0]).toMatchObject({ connectorId: "fake", status: "pending" });
  });
  it("tells the bot to reconnect and reuses the pending card on replay", async () => {
    const f = fixture([{ ...entry, connected: true }]);
    f.providers[0]!.needsReconnect = async () => true;
    expect(await f.call()).toMatchObject({
      status: "pending",
      message:
        "Connection card shown. The saved connection gives this app no tools, so the user must reconnect it. Wait for them to do so.",
    });
    expect(await f.call("Gmail", "another-effect")).toMatchObject({
      status: "pending",
      message:
        "Connection card already shown. The saved connection gives this app no tools, so the user must reconnect it. Wait for them to do so.",
    });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.blocks[0]).toMatchObject({ status: "pending" });
  });
});

describe("built-in MCP presets", () => {
  const githubPreset: McpSourcePreset = {
    id: "github",
    name: "GitHub",
    description: "Read repositories, issues, and pull requests",
    site: "https://github.com",
    url: "https://api.githubcopilot.com/mcp/",
    featured: true,
    credentialHelpUrl: "https://github.com/settings/personal-access-tokens/new",
  };
  const linearPreset: McpSourcePreset = {
    id: "linear",
    name: "Linear",
    description: "Manage issues, projects, and cycles",
    site: "https://linear.app",
    url: "https://mcp.linear.app/mcp",
    signIn: true,
    featured: true,
  };
  const openPreset: McpSourcePreset = {
    id: "open-docs",
    name: "Open Docs",
    description: "Search public documentation",
    site: "https://docs.example.com",
    url: "https://docs.example.com/mcp",
    noAuth: true,
  };

  function presetFixture(
    installs: { kind?: string; source: string; secretId: string | null; config?: unknown }[] = [],
    servers: {
      id?: string;
      spaceId?: string;
      endpoint: string | null;
      secretId: string | null;
      name?: string;
      slug?: string;
    }[] = [],
    policy: { allowPersonalMcp?: boolean; allowCustomApis?: boolean } = {},
  ) {
    const f = fixture([]);
    Object.assign(f.deps.prisma, {
      space: {
        findUniqueOrThrow: async () => ({
          organization: {
            allowPersonalMcp: policy.allowPersonalMcp ?? true,
            allowCustomApis: policy.allowCustomApis ?? true,
          },
        }),
      },
      spacePolicy: { findUnique: async () => null },
      capabilityInstall: {
        findMany: vi.fn(async () => installs.map((row) => ({ kind: row.kind ?? "mcp", ...row }))),
      },
      mcpServer: { findMany: vi.fn(async () => servers) },
    });
    return f;
  }

  it("shows a preset card when no managed connector provider is configured", async () => {
    const f = presetFixture();
    const result = await connectApp(f.deps, [], f.context, f.target, "GitHub", "effect", [
      githubPreset,
    ]);
    expect(result).toMatchObject({ status: "pending" });
    expect(stored[0]?.blocks[0]).toMatchObject({
      kind: "app_connect",
      connectorId: MCP_PRESET_CONNECTOR_ID,
      provider: "github",
      name: "GitHub",
      status: "pending",
    });
  });

  it("treats an installed bearer preset as connected without posting a card", async () => {
    const f = presetFixture([
      { source: "https://api.githubcopilot.com/mcp/", secretId: "secret-1" },
    ]);
    const result = await connectApp(f.deps, [], f.context, f.target, "github", "effect", [
      githubPreset,
    ]);
    expect(result).toMatchObject({ status: "connected" });
    expect(stored).toHaveLength(0);
  });

  it("asks for a token when a bearer preset is saved without one", async () => {
    const endpoint = "https://api.githubcopilot.com/mcp/";
    for (const f of [
      presetFixture([], [{ endpoint, secretId: null }]),
      presetFixture([{ source: endpoint, secretId: null }]),
    ]) {
      stored.length = 0;
      expect(
        await connectApp(f.deps, [], f.context, f.target, "github", "effect", [githubPreset]),
      ).toMatchObject({ status: "pending" });
      expect(stored[0]?.blocks[0]).toMatchObject({ kind: "app_connect", provider: "github" });
    }
  });

  it("treats a preset that needs no sign-in as connected without a secret", async () => {
    for (const f of [
      presetFixture([], [{ endpoint: openPreset.url!, secretId: null }]),
      presetFixture([{ source: openPreset.url!, secretId: null }]),
    ]) {
      expect(
        await connectApp(f.deps, [], f.context, f.target, "open-docs", "effect", [openPreset]),
      ).toMatchObject({ status: "connected" });
    }
    expect(stored).toHaveLength(0);
  });

  it("offers another OAuth account even when the original server has a saved secret", async () => {
    const unsigned = presetFixture(
      [],
      [{ endpoint: "https://mcp.linear.app/mcp", secretId: null }],
    );
    expect(
      await connectApp(unsigned.deps, [], unsigned.context, unsigned.target, "linear", "e1", [
        linearPreset,
      ]),
    ).toMatchObject({ status: "pending" });
    stored.length = 0;

    const signedIn = presetFixture(
      [],
      [
        {
          id: "original",
          spaceId: "space",
          endpoint: "https://mcp.linear.app/mcp",
          secretId: "secret-1",
        },
      ],
    );
    expect(
      await connectApp(signedIn.deps, [], signedIn.context, signedIn.target, "linear", "e2", [
        linearPreset,
      ]),
    ).toMatchObject({ status: "pending" });
    expect(stored[0]?.blocks[0]).toMatchObject({ status: "pending", accountParentId: "original" });
  });

  it("keeps one pending card when the same run discovers a newly added server", async () => {
    const servers: { id: string; spaceId: string; endpoint: string; secretId: null }[] = [];
    const f = presetFixture([], servers);
    await connectApp(f.deps, [], f.context, f.target, "linear", "first", [linearPreset]);
    servers.push({ id: "new", spaceId: "space", endpoint: linearPreset.url!, secretId: null });
    await connectApp(f.deps, [], f.context, f.target, "linear", "second", [linearPreset]);
    expect(stored).toHaveLength(1);
  });

  it("shows the requester one personal card per run even if sign-in finishes mid-run", async () => {
    const f = presetFixture();
    const request = (runId: string, effect: string) =>
      connectApp(f.deps, [], f.context, { ...f.target, id: runId }, "linear", effect, [
        linearPreset,
      ]);
    await request("first", "show");
    const card = stored[0]?.blocks[0];
    expect(card).toMatchObject({ requestedByUserId: f.context.userId });
    if (card?.kind !== "app_connect") throw new Error("Missing app card");
    card.status = "connected";
    expect(await request("first", "repeat")).toMatchObject({
      status: "connected",
      accessVerified: false,
    });
    expect(stored).toHaveLength(1);
    expect(await request("next", "retry")).toMatchObject({ status: "pending" });
    expect(stored).toHaveLength(2);
  });

  it("reopens the available server from another Space without offering to add accounts there", async () => {
    const f = presetFixture(
      [],
      [{ id: "other", spaceId: "other-space", endpoint: linearPreset.url!, secretId: "saved" }],
    );
    await connectApp(f.deps, [], f.context, f.target, "linear", "reopen", [linearPreset]);
    expect(stored[0]?.blocks[0]).toMatchObject({ accountServerId: "other" });
    expect(stored[0]?.blocks[0]).not.toHaveProperty("accountParentId");
  });

  it("offers editable-URL presets and treats them as connected once signed in", async () => {
    const t3Preset: McpSourcePreset = {
      id: "t3code",
      name: "T3 Code",
      description: "Run coding tasks in your T3 Code environment",
      urlPlaceholder: "https://…/mcp",
      signIn: true,
    };
    const executorPreset: McpSourcePreset = {
      id: "executor",
      name: "Executor",
      defaultUrl: "https://mcp.executor.sh/mcp",
      signIn: true,
    };

    const empty = presetFixture();
    expect(
      await connectApp(empty.deps, [], empty.context, empty.target, "t3code", "e1", [t3Preset]),
    ).toMatchObject({ status: "pending" });
    expect(stored[0]?.blocks[0]).toMatchObject({
      kind: "app_connect",
      connectorId: MCP_PRESET_CONNECTOR_ID,
      provider: "t3code",
      name: "T3 Code",
    });
    stored.length = 0;

    // A saved server without OAuth credentials is not yet connected.
    const unsigned = presetFixture(
      [],
      [
        {
          endpoint: "https://user.t3.connect/mcp",
          secretId: null,
          name: "T3 Code",
          slug: "t3-code",
        },
      ],
    );
    expect(
      await connectApp(unsigned.deps, [], unsigned.context, unsigned.target, "T3 Code", "e2", [
        t3Preset,
      ]),
    ).toMatchObject({ status: "pending" });
    stored.length = 0;

    // Once signed in, both a custom-URL server (matched by name/slug) and a defaultUrl server count.
    const connected = presetFixture(
      [],
      [
        {
          endpoint: "https://user.t3.connect/mcp",
          secretId: "secret-t3",
          name: "T3 Code",
          slug: "t3-code",
        },
        {
          endpoint: "https://mcp.executor.sh/mcp",
          secretId: "secret-exec",
          name: "Custom Gateway",
          slug: "custom-gateway",
        },
      ],
    );
    expect(
      await connectApp(connected.deps, [], connected.context, connected.target, "t3code", "e3", [
        t3Preset,
      ]),
    ).toMatchObject({ status: "connected" });
    expect(
      await connectApp(connected.deps, [], connected.context, connected.target, "executor", "e4", [
        executorPreset,
      ]),
    ).toMatchObject({ status: "connected" });
    expect(stored).toHaveLength(0);
  });

  it("prefers a managed provider entry over an MCP preset for the same app", async () => {
    const f = presetFixture();
    const managedProviders = [
      {
        describe: () => ({ id: "composio" }),
        catalog: async () => [
          { ...entry, connectorId: "composio", slug: "github", name: "GitHub" },
        ],
      },
    ] as unknown as ManagedConnectorProvider[];
    await connectApp(f.deps, managedProviders, f.context, f.target, "github", "effect", [
      githubPreset,
    ]);
    expect(stored[0]?.blocks[0]).toMatchObject({ connectorId: "composio", provider: "github" });
  });

  it("explains inline OAuth client setup and the Composio alternative when no default client is configured", async () => {
    const gmailPreset: McpSourcePreset = {
      id: "gmail",
      name: "Gmail",
      description: "Read, draft, and send email",
      url: "https://gmailmcp.googleapis.com/mcp/v1",
      signIn: true,
    };
    const composioPreset: McpSourcePreset = {
      id: "composio",
      name: "Composio",
      description: "Use hundreds of apps through one connection",
      url: "https://connect.composio.dev/mcp",
      signIn: true,
    };

    const withoutDefault = presetFixture();
    const res = await connectApp(
      { ...withoutDefault.deps, hasDefaultMcpOAuthClient: async () => false },
      [],
      withoutDefault.context,
      withoutDefault.target,
      "gmail",
      "e-gmail-1",
      [gmailPreset, composioPreset],
    );
    expect(res).toMatchObject({ status: "pending" });
    expect("message" in res && res.message).toContain("OAuth client ID and secret");
    expect("message" in res && res.message).toContain("Composio");

    const saved = presetFixture(
      [],
      [{ id: "saved", spaceId: "space", endpoint: gmailPreset.url!, secretId: "saved-client" }],
    );
    const retry = await connectApp(
      saved.deps,
      [],
      saved.context,
      { ...saved.target, id: "retry" },
      "gmail",
      "retry",
      [gmailPreset, composioPreset],
    );
    expect(retry).toMatchObject({ status: "pending" });
    expect("message" in retry && retry.message).not.toContain("OAuth client ID");

    const withDefault = presetFixture();
    const resDefault = await connectApp(
      { ...withDefault.deps, hasDefaultMcpOAuthClient: async () => true },
      [],
      withDefault.context,
      { ...withDefault.target, id: "run-2" },
      "gmail",
      "e-gmail-2",
      [gmailPreset, composioPreset],
    );
    expect(resDefault).toMatchObject({
      status: "pending",
      message: "Connection card shown. Wait for the user to connect the app.",
    });
  });

  it("offers Postiz OAuth on hosted origins and Postiz Public API on ordinary self-hosts", async () => {
    const hostedPresets = mcpSourcePresetsFor("https://app.rakazo.com");
    const selfHostedPresets = mcpSourcePresetsFor("https://rakazo.self-hosted.example");

    const hosted = presetFixture();
    await connectApp(
      hosted.deps,
      [],
      hosted.context,
      hosted.target,
      "Postiz",
      "e-hosted",
      hostedPresets,
    );
    expect(stored[0]?.blocks[0]).toMatchObject({
      kind: "app_connect",
      connectorId: MCP_PRESET_CONNECTOR_ID,
      provider: "postiz",
      name: "Postiz",
      requestedByUserId: "user",
    });
    stored.length = 0;

    const selfHosted = presetFixture();
    await connectApp(
      selfHosted.deps,
      [],
      selfHosted.context,
      selfHosted.target,
      "Postiz",
      "e-self",
      selfHostedPresets,
    );
    expect(stored[0]?.blocks[0]).toMatchObject({
      kind: "app_connect",
      connectorId: MCP_PRESET_CONNECTOR_ID,
      provider: "postiz-api",
      name: "Postiz",
    });
    expect(stored[0]?.blocks[0]).not.toHaveProperty("requestedByUserId");
    stored.length = 0;

    const connectedApi = presetFixture([
      {
        kind: "api",
        source: "https://api.postiz.com/public/v1",
        secretId: "sec-postiz",
        config: { preset: "postiz-api" },
      },
    ]);
    expect(
      await connectApp(
        connectedApi.deps,
        [],
        connectedApi.context,
        connectedApi.target,
        "postiz",
        "e-connected",
        selfHostedPresets,
      ),
    ).toMatchObject({ status: "connected" });
    expect(stored).toHaveLength(0);

    // Organization policy disabling custom APIs blocks offering the Postiz API preset.
    const blocked = presetFixture([], [], { allowPersonalMcp: true, allowCustomApis: false });
    expect(
      await connectApp(
        blocked.deps,
        [],
        blocked.context,
        blocked.target,
        "Postiz",
        "e-blocked",
        selfHostedPresets,
      ),
    ).toHaveProperty("error");
    expect(stored).toHaveLength(0);
  });
});
