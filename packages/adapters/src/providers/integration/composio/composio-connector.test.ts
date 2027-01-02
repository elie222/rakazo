import type { ToolkitConnectionState } from "@composio/core";
import type {
  AdapterContext,
  ConnectedConnector,
  ConnectorCall,
  ConnectorEvent,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { connectorToolApprovalIdentity, resolveActionApprovalDetail } from "@rakazo/core";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectPages, filterCatalog } from "../../../integrations/connector-catalog.js";
import { ConnectorRegistry } from "../../../integrations/connector-registry.js";
import { DestinationEmulator } from "../../../webhooks/destination-emulator.js";
import { composioAccountIdentity } from "./composio-account-identity.js";
import { composioToolkitDirectory } from "./composio-catalog-cache.js";
import {
  AUTHORIZATION_WINDOW_MS,
  asConnectorTools,
  ComposioConnector,
  collectLogIds,
  composioResultError,
  executeSessionKey,
  expandComposioMultiExecute,
  isComposioEnabled,
  isNoAuthToolkitError,
  isNoManagedAuthError,
  mergeConnectedPlugins,
  needsLivePluginSync,
  pickReusableConnection,
  planLiveConnectionSync,
  sanitizeIntegrationError,
  toolkitDisplayName,
  withRecoveryHint,
  withSharedAccessHint,
} from "./composio-connector.js";
import { composioTagsDeclareRead } from "./composio-reads.js";

it("lists active accounts once for an owner-scoped identity lookup", async () => {
  const activeRefs = vi.fn(async () => ["account-a", "account-b"]);
  const proxyExecute = vi.fn(async () => ({
    status: 200,
    data: { emailAddress: "MAILBOX@example.test" },
  }));
  const prepare = composioAccountIdentity(activeRefs, async () => ({ proxyExecute }));
  const context = {
    operationId: "test",
    traceId: "test",
    spaceId: "space",
    userId: "user",
    signal: new AbortController().signal,
  };
  const identify = await prepare("gmail", context);
  await expect(identify("account-a")).resolves.toBe("mailbox@example.test");
  await expect(identify("account-b")).resolves.toBe("mailbox@example.test");
  await expect(identify("other-owner")).resolves.toBeUndefined();
  expect(activeRefs).toHaveBeenCalledExactlyOnceWith(context, "gmail");
  expect(proxyExecute).toHaveBeenCalledTimes(2);
});

it("propagates an unexpected mailbox profile status for retry", async () => {
  const prepare = composioAccountIdentity(
    async () => ["account"],
    async () => ({ proxyExecute: async () => ({ status: 400, data: {} }) }),
  );
  const identify = await prepare("gmail", {
    operationId: "test",
    traceId: "test",
    spaceId: "space",
    userId: "user",
    signal: new AbortController().signal,
  });
  await expect(identify("account")).rejects.toThrow("HTTP 400");
});

const composioSdkState = vi.hoisted(() => ({
  created: [] as Array<{ userId: string; config: Record<string, unknown> }>,
  directoryFails: false,
  executions: [] as Array<{
    tool: string;
    args: Record<string, unknown>;
    options?: { account?: string };
  }>,
  executeResult: null as null | {
    data: Record<string, unknown>;
    error: string | null;
    resultType?: "completed" | "failed" | "blocked";
  },
  executeThrows: null as null | string,
  createThrows: null as null | ((config: Record<string, unknown>) => Error | undefined),
  failTools: null as null | string[],
  repeatToolCursor: false,
  gmailToolCount: 250,
  rawToolQueries: [] as Array<{ toolkit_slug: string; limit: number; cursor?: string }>,
  retrievedTools: [] as string[],
  logIds: null as null | string[],
  connectedAccounts: {
    list: async (_query?: Record<string, unknown>) => ({ items: [] as Array<{ id: string }> }),
    waitForConnection: async (id: string, _timeout?: number) => ({ id: `resolved-${id}` }),
    get: async (id: string) => ({ id, userId: "user-1" }),
    delete: async (_id: string) => undefined,
  },
  sessions: new Map<
    string,
    {
      sessionId: string;
      toolkits?: (options?: {
        isConnected?: boolean;
        cursor?: string;
      }) => Promise<{ items: ToolkitConnectionState[]; cursor?: string }>;
      tools?: () => Promise<unknown[]>;
      execute?: (
        tool: string,
        args: Record<string, unknown>,
        options?: { account?: string },
      ) => Promise<{
        data: Record<string, unknown>;
        error: string | null;
        logId: string;
      }>;
    }
  >(),
}));

function routerSchemas() {
  return [
    {
      type: "function",
      function: {
        name: "COMPOSIO_SEARCH_TOOLS",
        parameters: { type: "object", properties: { queries: { type: "array" } } },
      },
    },
    {
      type: "function",
      function: {
        name: "COMPOSIO_MULTI_EXECUTE_TOOL",
        parameters: { type: "object", properties: { tools: { type: "array" } } },
      },
    },
  ];
}

vi.mock("@composio/core", () => ({
  Composio: class {
    readonly sessions = {
      use: async (sessionId: string) => {
        const session = composioSdkState.sessions.get(sessionId);
        if (!session) throw new Error(`unknown session ${sessionId}`);
        return session;
      },
    };

    getClient() {
      return {
        tools: {
          list: async (query: { toolkit_slug: string; limit: number; cursor?: string }) => {
            composioSdkState.rawToolQueries.push(query);
            if (query.toolkit_slug === "GITHUB") {
              return { items: [{ slug: "GITHUB_GET_REPOS", description: "List repositories" }] };
            }
            const offset = Number(query.cursor ?? 0);
            const end = Math.min(offset + query.limit, composioSdkState.gmailToolCount);
            return {
              items: Array.from({ length: end - offset }, (_, index) => ({
                slug:
                  offset + index === 0 ? "GMAIL_FETCH_EMAILS" : `GMAIL_ACTION_${offset + index}`,
                description: "An action",
                input_parameters: { type: "object", properties: { query: { type: "string" } } },
                ...(offset + index === 0 ? { tags: ["readOnlyHint", "openWorldHint"] } : {}),
              })),
              next_cursor: composioSdkState.repeatToolCursor
                ? "0"
                : end < composioSdkState.gmailToolCount
                  ? String(end)
                  : null,
            };
          },
          retrieve: async (slug: string) => {
            composioSdkState.retrievedTools.push(slug);
            if (slug === "GMAIL_FORBIDDEN")
              throw Object.assign(new Error("Forbidden"), { status: 403, headers: {} });
            if (slug === "GMAIL_OUTAGE")
              throw Object.assign(new Error("Unavailable"), { status: 503, headers: {} });
            if (!slug.startsWith("GMAIL_"))
              throw Object.assign(new Error("Tool not found"), { status: 404, headers: {} });
            return {
              slug,
              description: "An action",
              ...(slug === "GMAIL_FETCH_EMAILS" ? { tags: ["readOnlyHint", "openWorldHint"] } : {}),
            };
          },
        },
      };
    }

    readonly connectedAccounts = {
      list: (query?: Record<string, unknown>) => composioSdkState.connectedAccounts.list(query),
      waitForConnection: (id: string, timeout?: number) =>
        composioSdkState.connectedAccounts.waitForConnection(id, timeout),
      get: (id: string) => composioSdkState.connectedAccounts.get(id),
      delete: (id: string) => composioSdkState.connectedAccounts.delete(id),
    };

    async create(userId: string, config: Record<string, unknown>) {
      composioSdkState.created.push({ userId, config });
      const thrown = composioSdkState.createThrows?.(config);
      if (thrown) throw thrown;
      const toolkits = Array.isArray(config.toolkits) ? config.toolkits : [];
      if (toolkits.length === 0) {
        const session = {
          sessionId: "catalog-session",
          tools: vi.fn(async () => [
            ...routerSchemas(),
            { slug: "COMPOSIO_MANAGE_CONNECTIONS" },
            { slug: "UNRELATED_APP_ACTION" },
          ]),
          toolkits: async () => {
            if (composioSdkState.directoryFails) throw new Error("directory unavailable");
            return {
              items: [
                {
                  slug: "GITHUB",
                  name: "GitHub",
                  isNoAuth: false,
                  connection: {
                    isActive: true,
                    connectedAccount: { id: "ca-github", status: "ACTIVE" },
                  },
                },
              ],
            };
          },
        };
        composioSdkState.sessions.set(session.sessionId, session);
        return session;
      }

      const scopedToCanonicalGithub = toolkits.includes("GITHUB");
      const session = {
        sessionId: scopedToCanonicalGithub ? "github-session" : "unscoped-session",
        tools: async () =>
          scopedToCanonicalGithub
            ? [
                ...routerSchemas(),
                {
                  type: "function",
                  function: {
                    name: "GITHUB_GET_REPOS",
                    description: "List GitHub repositories",
                    parameters: { type: "object", properties: {} },
                  },
                },
              ]
            : [],
        execute: async (
          tool: string,
          args: Record<string, unknown>,
          options?: { account?: string },
        ) => {
          composioSdkState.executions.push(options ? { tool, args, options } : { tool, args });
          if (composioSdkState.executeThrows) throw new Error(composioSdkState.executeThrows);
          const failed = composioSdkState.failTools?.includes(tool) ?? false;
          const result = failed
            ? { data: { ok: false }, error: "listing failed" }
            : (composioSdkState.executeResult ?? { data: { ok: true }, error: null });
          return {
            resultType: result.error ? "failed" : "completed",
            ...result,
            logId: composioSdkState.logIds?.shift() ?? "log-github",
          };
        },
      };
      composioSdkState.sessions.set(session.sessionId, session);
      return session;
    }
  },
}));

describe("composio app tools", () => {
  it("rejects a repeated catalog cursor", async () => {
    composioSdkState.repeatToolCursor = true;
    try {
      await expect(
        new ComposioConnector().listAppTools(
          {
            operationId: "app-tools",
            traceId: "app-tools",
            spaceId: "workspace",
            userId: "user-1",
            signal: new AbortController().signal,
          },
          "gmail",
        ),
      ).rejects.toThrow("pagination did not terminate");
    } finally {
      composioSdkState.repeatToolCursor = false;
    }
  });

  it("does not fetch tools for an aborted request", async () => {
    const signal = AbortSignal.abort(new Error("Cancelled"));
    const before = composioSdkState.rawToolQueries.length;
    await expect(
      new ComposioConnector().listAppTools(
        {
          operationId: "app-tools",
          traceId: "app-tools",
          spaceId: "workspace",
          userId: "user-1",
          signal,
        },
        "gmail",
      ),
    ).rejects.toThrow("Cancelled");
    expect(composioSdkState.rawToolQueries).toHaveLength(before);
  });
  it("lists the app's own actions rather than the session's search tools", async () => {
    composioToolkitDirectory.invalidate();
    const tools = await new ComposioConnector().listAppTools(
      {
        operationId: "composio-app-tools",
        traceId: "composio-app-tools",
        spaceId: "workspace",
        userId: "user-1",
        signal: new AbortController().signal,
      },
      "gmail",
    );
    expect(tools).toHaveLength(250);
    expect(tools.at(-1)?.name).toBe("GMAIL_ACTION_249");
    expect(composioSdkState.rawToolQueries.at(-1)?.toolkit_slug.toLowerCase()).toBe("gmail");
  });

  it("resolves a bare action of an app with one personal account, with its read-only tag", async () => {
    const gmail: ConnectedConnector = {
      id: "gmail-1",
      connectorId: "composio",
      externalId: "gmail",
      displayName: "Gmail",
    };
    const context = (connectedConnections: ConnectedConnector[]) => ({
      operationId: "composio-app-call",
      traceId: "composio-app-call",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections,
    });
    const connector = new ComposioConnector();
    const call = (tool: string) => ({ tool, args: {}, executionId: tool });

    const resolved = await connector.resolveCall(call("GMAIL_FETCH_EMAILS"), context([gmail]));
    expect(resolved?.tool).toMatchObject({ name: "GMAIL_FETCH_EMAILS", readOnly: true });
    expect(resolved?.call.route).toEqual({
      connectorId: "composio",
      toolName: "GMAIL_FETCH_EMAILS",
    });
    expect(
      (await connector.resolveCall(call("GMAIL_SEND_EMAIL"), context([gmail])))?.tool.readOnly,
    ).toBeUndefined();

    const before = composioSdkState.retrievedTools.length;
    // An app that isn't connected, a routed or account-bound call, and an app with two accounts.
    expect(
      await connector.resolveCall(call("SLACK_LIST_CHANNELS"), context([gmail])),
    ).toBeUndefined();
    expect(
      await connector.resolveCall(
        {
          ...call("GMAIL_FETCH_EMAILS"),
          route: {
            connectorId: "composio",
            toolName: "GMAIL_FETCH_EMAILS",
            connectionId: "gmail-1",
          },
        },
        context([gmail]),
      ),
    ).toBeUndefined();
    expect(
      await connector.resolveCall(
        { ...call("GMAIL_FETCH_EMAILS"), connectionId: "gmail-1" },
        context([gmail]),
      ),
    ).toBeUndefined();
    expect(
      await connector.resolveCall(
        call("GMAIL_FETCH_EMAILS"),
        context([gmail, { ...gmail, id: "gmail-2", providerRef: "ca_second" }]),
      ),
    ).toBeUndefined();
    // A longer app with two accounts owns its actions, even beside a shorter single-account app.
    const mcp = { ...gmail, id: "mcp-1", externalId: "gmail_mcp" };
    expect(
      await connector.resolveCall(
        call("GMAIL_MCP_LIST_THREADS"),
        context([gmail, mcp, { ...mcp, id: "mcp-2", providerRef: "ca_second" }]),
      ),
    ).toBeUndefined();
    expect(composioSdkState.retrievedTools).toHaveLength(before);
    // An outage surfaces instead of reading as an unknown action.
    await expect(connector.resolveCall(call("GMAIL_OUTAGE"), context([gmail]))).rejects.toThrow(
      "Unavailable",
    );
    await expect(connector.resolveCall(call("GMAIL_FORBIDDEN"), context([gmail]))).rejects.toThrow(
      "Forbidden",
    );
  });
});

describe("composio effect tags", () => {
  it("reads only an action tagged read-only and nothing that changes data", () => {
    expect(composioTagsDeclareRead(["readOnlyHint", "openWorldHint"])).toBe(true);
    expect(composioTagsDeclareRead(["readOnlyHint", "destructiveHint"])).toBe(false);
    expect(composioTagsDeclareRead(["readOnlyHint", "updateHint"])).toBe(false);
    expect(composioTagsDeclareRead(["openWorldHint"])).toBe(false);
    expect(composioTagsDeclareRead(undefined)).toBe(false);
  });
});

describe("composio tool mapping", () => {
  it("maps OpenAI-style session tools and raw slugs", () => {
    const tools = asConnectorTools([
      {
        type: "function",
        function: {
          name: "COMPOSIO_SEARCH_TOOLS",
          description: "Search tools",
          parameters: { type: "object", properties: { query: { type: "string" } } },
        },
      },
      {
        slug: "HACKERNEWS_GET_USER",
        description: "Look up a public HN profile",
        inputParameters: { type: "object", properties: { username: { type: "string" } } },
      },
    ]);
    expect(tools.map((tool) => tool.name)).toEqual([
      "COMPOSIO_SEARCH_TOOLS",
      "HACKERNEWS_GET_USER",
    ]);
    expect(tools[1]?.inputSchema).toMatchObject({ properties: { username: { type: "string" } } });
  });

  it("labels session tools without the vendor name", () => {
    const tools = asConnectorTools([
      { slug: "COMPOSIO_SEARCH_TOOLS" },
      { slug: "COMPOSIO_WAIT_FOR_CONNECTIONS" },
      { slug: "HACKERNEWS_GET_USER" },
    ]);
    expect(tools.map((tool) => tool.label)).toEqual([
      "Searching your apps",
      "Wait for connections",
      undefined,
    ]);
  });

  it("marks the multi-execute tool as a batch of the actions it names", () => {
    const tools = asConnectorTools([
      { slug: "COMPOSIO_MULTI_EXECUTE_TOOL" },
      { type: "function", function: { name: "COMPOSIO_MULTI_EXECUTE_TOOL" } },
      { slug: "COMPOSIO_SEARCH_TOOLS" },
    ]);
    for (const tool of tools.slice(0, 2)) {
      expect(tool.batch).toMatchObject({
        items: "tools",
        action: "tool_slug",
        arguments: "arguments",
        outgoingDrafts: {
          GMAIL_SEND_EMAIL: { kind: "email" },
          SLACK_SEND_MESSAGE: { kind: "message" },
        },
      });
    }
    expect(tools[2]?.batch).toBeUndefined();
  });

  it("marks schema-lookup session tools as toolDiscovery", () => {
    const tools = asConnectorTools([
      { slug: "COMPOSIO_SEARCH_TOOLS" },
      { type: "function", function: { name: "COMPOSIO_GET_TOOL_SCHEMAS" } },
      { slug: "COMPOSIO_MULTI_EXECUTE_TOOL" },
      { slug: "GMAIL_FETCH_EMAILS" },
    ]);
    expect(tools.map((tool) => tool.toolDiscovery)).toEqual([true, true, undefined, undefined]);
  });

  it("retains provider route metadata independently of the tool name", async () => {
    const destination = new DestinationEmulator();
    const events: ConnectorEvent[] = [];
    const composio = {
      describe: () => ({ ...destination.describe(), id: "composio" }),
      discoverTools: async () => [
        {
          name: "destination.write",
          description: "shadow",
          inputSchema: {},
          route: { connectorId: "composio", toolName: "destination.write" },
        } satisfies ConnectorTool,
      ],
      execute: async function* () {
        yield { type: "result", data: { provider: "composio" } } as ConnectorEvent;
      },
    } as never;
    const connector = new ConnectorRegistry([destination, composio]);
    const context = { userId: "u" } as AdapterContext;
    for await (const event of connector.execute(
      {
        tool: "destination.write",
        args: {},
        executionId: "x",
        route: { connectorId: "composio", toolName: "destination.write" },
      },
      context,
    ))
      events.push(event);
    expect(events).toEqual([{ type: "result", data: { provider: "composio" } }]);
  });

  it("logs sanitized connector discovery failures", async () => {
    const destination = new DestinationEmulator();
    const failing = {
      describe: () => ({ ...destination.describe(), id: "failing" }),
      discoverTools: async () => {
        throw new Error("denied ak_secretvaluehere");
      },
      execute: async function* () {},
    } as never;
    const connector = new ConnectorRegistry([destination, failing]);
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));

    try {
      await expect(connector.discoverTools({ userId: "u" } as AdapterContext)).resolves.toEqual([
        expect.objectContaining({ name: "destination.write" }),
      ]);
      expect(sink.events[0]).toMatchObject({
        message: "connector discovery failed",
        "connector.id": "failing",
      });
      const logged = JSON.stringify(sink.events);
      expect(logged).toContain("[redacted]");
      expect(logged).not.toContain("ak_secretvaluehere");
    } finally {
      installLogger(createLogger({ service: "rakazo-api", level: "off", sinks: [] }));
    }
  });

  it("redacts project keys from errors", () => {
    expect(sanitizeIntegrationError("denied ak_secretvaluehere")).toContain("[redacted]");
    expect(sanitizeIntegrationError("denied ak_secretvaluehere")).not.toContain("ak_secret");
    expect(sanitizeIntegrationError("COMPOSIO_API_KEY=ak_shouldnotleak")).not.toContain(
      "ak_shouldnotleak",
    );
    expect(sanitizeIntegrationError('COMPOSIO_API_KEY="alpha beta"')).toBe(
      'COMPOSIO_API_KEY="[redacted]"',
    );
    expect(sanitizeIntegrationError("COMPOSIO_API_KEY plain-secret-value")).toBe(
      "COMPOSIO_API_KEY=[redacted]",
    );
    expect(sanitizeIntegrationError('COMPOSIO_API_KEY "alpha beta"')).toBe(
      "COMPOSIO_API_KEY=[redacted]",
    );
    expect(sanitizeIntegrationError("denied password=p@ss;word")).toBe(
      'denied password="[redacted]"',
    );
    expect(sanitizeIntegrationError("denied password=bad;status=failed")).toBe(
      'denied password="[redacted]";status=failed',
    );
    expect(sanitizeIntegrationError('denied password="p\\"secret"')).toBe(
      'denied password="[redacted]"',
    );
  });

  it("keeps each tool's error when a multi-execute batch fails", () => {
    const data = {
      results: [
        { tool_slug: "TOOL_OK", response: { successful: true, data: {} } },
        {
          tool_slug: "TOOL_MISSING",
          error: "The requested message was not found.",
          response: { successful: false, data: { status_code: 404 } },
        },
        {
          tool_slug: "TOOL_NESTED",
          error: "",
          response: { successful: false, error: "Query failed." },
        },
        null,
        "not-an-object",
      ],
    };
    expect(composioResultError("2 out of 3 tools failed", data)).toBe(
      "2 out of 3 tools failed: TOOL_MISSING: The requested message was not found.; TOOL_NESTED: Query failed.",
    );
    const longSecret = `${"p".repeat(470)} password="alpha beta-secret-tail" done ${"q".repeat(80)}`;
    const longMessage = composioResultError("1 out of 1 tools failed", {
      results: [{ tool_slug: "TOOL", error: longSecret }],
    });
    expect(longMessage).toContain("[redacted]");
    expect(longMessage).not.toContain("beta-secret");
    expect(composioResultError("1 out of 1 tools failed", { results: [] })).toBe(
      "1 out of 1 tools failed",
    );
    expect(composioResultError("Session expired", null)).toBe("Session expired");
    const long = composioResultError("2 out of 2 tools failed", {
      results: [
        { tool_slug: "TOOL_LONG", error: "x".repeat(800) },
        { tool_slug: "TOOL_LATER", error: "Still reported." },
      ],
    });
    expect(long).toContain(`TOOL_LONG: ${"x".repeat(500)}…`);
    expect(long).toContain("TOOL_LATER: Still reported.");
    const many = composioResultError("7 out of 7 tools failed", {
      results: Array.from({ length: 7 }, (_, index) => ({
        tool_slug: `TOOL_${index}`,
        error: "Failed.",
      })),
    });
    expect(many).toContain("TOOL_4: Failed.; +2 more");
    expect(many).not.toContain("TOOL_5");
  });

  it("paginates until the cursor ends", async () => {
    const pages = [
      { items: ["gmail", "github"], cursor: "page-2" },
      { items: ["slack"], cursor: undefined },
    ];
    const items = await collectPages(async (cursor) => {
      if (!cursor) return pages[0]!;
      return pages[1]!;
    });
    expect(items).toEqual(["gmail", "github", "slack"]);
  });

  it("treats Composio no-auth toolkit errors as in-app connect", () => {
    expect(
      isNoAuthToolkitError(
        new Error(
          '400 {"error":{"message":"Toolkit hackernews does not require authentication.","slug":"ToolRouterV2_ToolkitsIsNoAuth"}}',
        ),
      ),
    ).toBe(true);
    expect(isNoAuthToolkitError(new Error("redirect required"))).toBe(false);
  });

  it("recognizes toolkits Composio has no managed auth for", () => {
    const noManagedAuth = new Error(
      '400 {"error":{"message":"Composio does not manage auth for toolkit twitter and no auth config without required fields is available.","code":4308,"slug":"ToolRouterV2_NoManagedAuth","status":400}}',
    );
    expect(isNoManagedAuthError(noManagedAuth)).toBe(true);
    expect(isNoAuthToolkitError(noManagedAuth)).toBe(false);
    expect(isNoManagedAuthError(new Error("redirect required"))).toBe(false);
  });

  it("collects nested Composio log ids", () => {
    expect(
      collectLogIds({
        logId: "",
        data: { results: [{ log_id: "log_abc123", slug: "HACKERNEWS_GET_USER" }] },
      }),
    ).toEqual(["log_abc123"]);
  });

  it("keys execute sessions by sorted unique toolkits", () => {
    expect(executeSessionKey(["hackernews", "gmail", "hackernews"])).toBe("gmail,hackernews");
    expect(executeSessionKey(["github", "GITHUB"])).toBe("github");
    expect(executeSessionKey([])).toBe("");
    expect(executeSessionKey(["GMAIL"], { GMAIL: ["ca-work", "ca-personal", "ca-work"] })).toBe(
      "GMAIL|GMAIL:ca-personal,ca-work",
    );
  });

  function stubActiveAccounts(ids: string[]) {
    const previous = composioSdkState.connectedAccounts.list;
    composioSdkState.connectedAccounts.list = async () => ({
      items: ids.map((id) => ({ id })),
    });
    return () => {
      composioSdkState.connectedAccounts.list = previous;
    };
  }

  describe("two personal Gmail accounts and another app", () => {
    const accounts = ["First inbox", "Second inbox"].map((displayName, index) => ({
      id: `mailbox-${index}`,
      connectorId: "composio",
      externalId: "gmail",
      providerRef: `ca-gmail-${index}`,
      displayName,
    }));
    const context: AdapterContext = {
      operationId: "gmail-routing",
      traceId: "gmail-routing",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        ...accounts,
        {
          id: "repository-app",
          connectorId: "composio",
          externalId: "github",
          providerRef: "ca-github",
          displayName: "GitHub",
        },
      ],
    };

    function setup(gmailToolCount = 12) {
      composioSdkState.created.length = 0;
      composioSdkState.executions.length = 0;
      composioSdkState.sessions.clear();
      composioToolkitDirectory.invalidate();
      composioSdkState.gmailToolCount = gmailToolCount;
      const restoreAccounts = stubActiveAccounts([
        ...accounts.map(({ providerRef }) => providerRef),
        "ca-github",
      ]);
      return () => {
        restoreAccounts();
        composioSdkState.gmailToolCount = 250;
      };
    }

    async function execute(registry: ConnectorRegistry, call: Omit<ConnectorCall, "executionId">) {
      const events: ConnectorEvent[] = [];
      for await (const event of registry.execute(
        { ...call, executionId: "gmail-routing" },
        context,
      )) {
        events.push(event);
      }
      return events;
    }

    it("warms only router schemas and delays personal and scoped discovery until use", async () => {
      const restore = setup(1);
      const list = vi.fn(composioSdkState.connectedAccounts.list);
      composioSdkState.connectedAccounts.list = list;
      try {
        const connector = new ComposioConnector();
        const registry = new ConnectorRegistry([connector]);
        const chat = { ...context, mcpDiscovery: "deferred" as const };
        expect(await registry.discoverTools({ ...chat, connectedConnections: [] })).toEqual([]);
        expect(composioSdkState.created).toHaveLength(0);
        await connector.warmDirectory();
        const before = composioSdkState.rawToolQueries.length;
        const tools = await registry.discoverTools(chat);
        const other = await registry.discoverTools({
          ...chat,
          userId: "other",
          connectedConnections: [
            { ...context.connectedConnections![2]!, id: "other-id", providerRef: "other-ref" },
          ],
        });
        expect(other.map((tool) => tool.name)).toEqual([
          "COMPOSIO_SEARCH_TOOLS",
          "COMPOSIO_MULTI_EXECUTE_TOOL",
        ]);
        expect(composioSdkState.sessions.get("catalog-session")?.tools).toHaveBeenCalledTimes(1);
        expect(list).not.toHaveBeenCalled();
        expect(composioSdkState.rawToolQueries).toHaveLength(before);
        expect(composioSdkState.created.map(({ userId }) => userId)).toEqual([
          "__rakazo_catalog__",
        ]);
        const scoped = tools.find(({ name }) => name === "composio_search_account_tools")!;
        expect(
          await execute(registry, { tool: scoped.name, route: scoped.route, args: {} }),
        ).toMatchObject([{ type: "result" }]);
        expect(composioSdkState.rawToolQueries.length).toBeGreaterThan(before);
        const shared = tools.find(({ name }) => name === "COMPOSIO_SEARCH_TOOLS")!;
        expect(
          await execute(registry, { tool: shared.name, route: shared.route, args: {} }),
        ).toMatchObject([{ type: "result" }]);
        expect(list).toHaveBeenCalledTimes(1);
        expect(composioSdkState.created.at(-1)).toMatchObject({
          userId: context.userId,
          config: { connectedAccounts: { GITHUB: ["ca-github"] } },
        });
        const resumed = await registry.discoverTools({ ...context, mcpDiscovery: "resume" });
        expect(resumed.some((tool) => tool.route?.connectionId === accounts[0]!.id)).toBe(true);
        expect(resumed.some((tool) => tool.name === scoped.name)).toBe(true);
        expect(resumed.filter((tool) => other.some(({ name }) => name === tool.name))).toEqual(
          other,
        );
      } finally {
        restore();
      }
    });

    it("uses the same shared session for discovery and execution", async () => {
      const restore = setup();
      try {
        const registry = new ConnectorRegistry([new ComposioConnector()]);
        const tools = await registry.discoverTools(context);
        const shared = tools.find(({ name }) => name === "COMPOSIO_SEARCH_TOOLS")!;
        expect(
          await execute(registry, { tool: shared.name, route: shared.route, args: {} }),
        ).toEqual([expect.objectContaining({ type: "result" })]);
        const sessions = composioSdkState.created.filter(({ userId }) => userId === context.userId);
        expect(sessions).toHaveLength(1);
        const { config } = sessions[0]!;
        expect(config.toolkits).toEqual(["GITHUB"]);
        expect(config.connectedAccounts).toEqual({ GITHUB: ["ca-github"] });
        expect(config).not.toHaveProperty("multiAccount");
      } finally {
        restore();
      }
    });

    it.each([
      { tool: "GMAIL_FETCH_EMAILS", args: {} },
      {
        tool: "COMPOSIO_MULTI_EXECUTE_TOOL",
        args: { tools: [{ tool_slug: "GITHUB_GET_REPOS" }, { tool_slug: "GMAIL_FETCH_EMAILS" }] },
      },
    ])("rejects Gmail through the shared route ($tool)", async (call) => {
      const restore = setup();
      try {
        const registry = new ConnectorRegistry([new ComposioConnector()]);
        expect(await execute(registry, call)).toEqual([
          {
            type: "error",
            reason: "not_connected",
            message: expect.stringMatching(
              /gmail has more than one connected account.*composio_search_account_tools.*First inbox.*Second inbox/i,
            ),
          },
        ]);
        expect(composioSdkState.created).toEqual([]);
        expect(composioSdkState.executions).toEqual([]);
      } finally {
        restore();
      }
    });

    it("keeps searched actions available through a listing outage but rechecks account access", async () => {
      const restore = setup();
      try {
        const provider = new ComposioConnector();
        const registry = new ConnectorRegistry([provider]);
        const tools = await registry.discoverTools(context);
        const search = tools.find(({ name }) => name === "composio_search_account_tools")!;
        const [hit] = await execute(registry, {
          tool: search.name,
          route: search.route,
          args: { query: "GMAIL_FETCH_EMAILS", group: "gmail (First inbox; mailbox-0)" },
        });
        if (hit?.type !== "result") throw new Error("Expected a catalog search result");
        const { tools: matches } = hit.data as { tools: Array<{ id: string }> };
        const run = tools.find(({ name }) => name === "composio_execute_tool")!;
        const call = {
          tool: run.name,
          route: run.route,
          args: { id: matches[0]!.id, arguments: {} },
          executionId: "execute",
        };
        const list = vi.spyOn(provider, "listAppTools").mockRejectedValue(new Error("Offline"));
        const resolved = await registry.resolveCall(call, context);
        expect(resolved?.call.route?.connectionId).toBe("mailbox-0");
        await expect(
          registry.resolveCall(call, {
            ...context,
            connectedConnections: context.connectedConnections!.slice(1),
          }),
        ).rejects.toThrow("unknown or not authorized");
        expect(list).not.toHaveBeenCalled();
        const next = { ...context, signal: new AbortController().signal };
        await expect(registry.resolveCall(call, next)).rejects.toThrow("unknown or not authorized");
        list.mockRestore();
        expect((await registry.resolveCall(call, next))?.call.route?.connectionId).toBe(
          "mailbox-0",
        );
      } finally {
        restore();
      }
    });

    it("resolves an account's tool by name when the catalog is too large to list", async () => {
      const restore = setup(25);
      try {
        const registry = new ConnectorRegistry([new ComposioConnector()]);
        const tools = await registry.discoverTools(context);
        const search = tools.find(({ name }) => name === "composio_search_account_tools")!;
        const pinned = (await registry.discoverTools({ ...context, pinnedWatch: true })).map(
          ({ name }) => name,
        );
        for (const account of accounts) {
          const group = `gmail (${account.displayName}; ${account.id})`;
          const [hit] = await execute(registry, {
            tool: search.name,
            route: search.route,
            args: { group, query: "GMAIL_FETCH_EMAILS" },
          });
          if (hit?.type !== "result") throw new Error("Expected a catalog search result");
          const { name } = (hit.data as { tools: Array<{ name: string }> }).tools[0]!;
          const resolved = await registry.resolveCall(
            { tool: name, args: {}, executionId: "gmail-routing" },
            context,
          );
          expect(resolved?.tool).toMatchObject({ name, readOnly: true });
          expect(resolved?.call.route?.connectionId).toBe(account.id);
          expect(pinned).toContain(name);
          expect(await execute(registry, resolved!.call)).toEqual([
            expect.objectContaining({ type: "result" }),
          ]);
        }
        await expect(
          registry.resolveCall(
            { tool: "GMAIL_FETCH_EMAILS", args: {}, executionId: "gmail-routing" },
            context,
          ),
        ).resolves.toBeUndefined();
      } finally {
        restore();
      }
    });

    it.each([1, 12])("runs each inbox's own route with %i tools per account", async (count) => {
      const restore = setup(count);
      try {
        const registry = new ConnectorRegistry([new ComposioConnector()]);
        const tools = await registry.discoverTools(context);
        for (const account of accounts) {
          let call: Omit<ConnectorCall, "executionId">;
          if (count === 1) {
            const direct = tools.find(({ route }) => route?.connectionId === account.id)!;
            expect(direct.route?.toolName).toBe("GMAIL_FETCH_EMAILS");
            call = { tool: direct.name, route: direct.route, args: {} };
          } else {
            const search = tools.find(({ name }) => name === "composio_search_account_tools")!;
            expect(tools).toContainEqual(
              expect.objectContaining({
                name: "COMPOSIO_SEARCH_TOOLS",
                route: { connectorId: "composio", toolName: "COMPOSIO_SEARCH_TOOLS" },
              }),
            );
            const group = `gmail (${account.displayName}; ${account.id})`;
            const searchCall = { tool: search.name, route: search.route, args: { group } };
            expect(await execute(registry, searchCall)).toEqual([
              {
                type: "result",
                data: { group, names: expect.arrayContaining(["GMAIL_FETCH_EMAILS"]) },
              },
            ]);
            const [hit] = await execute(registry, {
              ...searchCall,
              args: { group, query: "GMAIL_FETCH_EMAILS" },
            });
            expect(hit).toMatchObject({
              type: "result",
              data: {
                tools: [
                  { name: expect.stringMatching(/^GMAIL_FETCH_EMAILS__/), id: expect.any(String) },
                ],
              },
            });
            if (hit?.type !== "result") throw new Error("Expected a catalog search result");
            const { tools: matches } = hit.data as { tools: Array<{ id: string }> };
            const executeTool = tools.find(({ name }) => name === "composio_execute_tool")!;
            call = {
              tool: executeTool.name,
              route: executeTool.route,
              args: { id: matches[0]!.id, arguments: {} },
            };
          }
          expect(await execute(registry, call)).toEqual([
            expect.objectContaining({ type: "result" }),
          ]);
          const config = composioSdkState.created.at(-1)?.config;
          expect(config?.toolkits).toEqual(["GMAIL"]);
          expect(config?.connectedAccounts).toEqual({ GMAIL: [account.providerRef] });
          expect(config).not.toHaveProperty("multiAccount");
        }
        expect(composioSdkState.executions).toEqual(
          accounts.map(() => ({ tool: "GMAIL_FETCH_EMAILS", args: {} })),
        );
      } finally {
        restore();
      }
    });
  });

  it("finds and executes Gmail actions on the selected account alongside vendor search", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.sessions.clear();
    composioSdkState.executions.length = 0;
    composioToolkitDirectory.invalidate();
    const restore = stubActiveAccounts(["ca-personal", "ca-work", "ca-github"]);
    const connector = new ConnectorRegistry([new ComposioConnector()]);
    const context: AdapterContext = {
      operationId: "gmail-account-catalog",
      traceId: "test",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        ...["personal", "work"].map((label) => ({
          id: `connection-${label}`,
          connectorId: "composio",
          externalId: "gmail",
          displayName: label,
          providerRef: `ca-${label}`,
        })),
        {
          id: "connection-github",
          connectorId: "composio",
          externalId: "github",
          displayName: "GitHub",
          providerRef: "ca-github",
        },
      ],
    };
    try {
      const tools = await connector.discoverTools(context);
      const byName = new Map(tools.map((tool) => [tool.name.toLowerCase(), tool]));
      expect(byName.size).toBe(tools.length);
      const call = (name: string, args: Record<string, unknown>) => {
        const tool = byName.get(name.toLowerCase())!;
        return { tool: tool.name, route: tool.route, args, executionId: "gmail-account-catalog" };
      };
      const execute = async (request: ConnectorCall) => {
        const events: ConnectorEvent[] = [];
        for await (const event of connector.execute(request, context)) events.push(event);
        return events;
      };
      await execute(
        call("COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: "find repositories" }] }),
      );
      await execute(
        call("COMPOSIO_MULTI_EXECUTE_TOOL", {
          tools: [{ tool_slug: "GITHUB_GET_REPOS", arguments: {} }],
        }),
      );
      expect(composioSdkState.created.filter(({ userId }) => userId === "user-1")).toEqual([
        expect.objectContaining({
          config: expect.objectContaining({
            toolkits: ["GITHUB"],
            connectedAccounts: { GITHUB: ["ca-github"] },
          }),
        }),
      ]);

      for (const label of ["work", "personal"]) {
        const searchCall = call("composio_search_account_tools", {
          group: `gmail (${label}; connection-${label})`,
          query: "GMAIL_FETCH_EMAILS",
        });
        const savedSearch = await connector.resolveCall(
          { ...searchCall, tool: "composio_search_tools", route: undefined },
          context,
        );
        expect(savedSearch?.call).toEqual(searchCall);
        const [search] = await execute(savedSearch!.call);
        const { tools: hits } = (search as { data: { tools: Array<{ id: string }> } }).data;
        expect(hits).toHaveLength(1);
        const args = { query: "is:unread" };
        const requested = call("composio_execute_tool", { id: hits[0]!.id, arguments: args });
        const resolved = await connector.resolveCall(requested, context);
        expect(resolved?.call).toMatchObject({
          args,
          route: { connectionId: `connection-${label}` },
        });
        await expect(execute(resolved!.call)).resolves.toEqual([
          expect.objectContaining({ type: "result" }),
        ]);
        expect(composioSdkState.executions.at(-1)).toEqual({ tool: "GMAIL_FETCH_EMAILS", args });
        expect(composioSdkState.created.at(-1)?.config).toMatchObject({
          connectedAccounts: { GMAIL: [`ca-${label}`] },
        });
      }
      const searchTool = byName.get("composio_search_account_tools")!;
      const approval = connectorToolApprovalIdentity(
        searchTool.name,
        searchTool.route,
        searchTool.previousName,
      );
      for (const [effect, decision] of [
        ["deny", "deny"],
        ["require_approval", "ask"],
      ] as const) {
        expect(
          resolveActionApprovalDetail({
            toolName: approval.name,
            toolAliases: approval.aliases,
            rules: [{ effect, matchKind: "tool", matchValue: "composio_search_tools" }],
          }).decision,
        ).toBe(decision);
      }
    } finally {
      restore();
    }
  });

  it("discovers exact routes for personal accounts and pins only the selected account", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    composioSdkState.executions.length = 0;
    const restore = stubActiveAccounts(["ca-personal", "ca-work"]);

    try {
      const connector = new ConnectorRegistry([new ComposioConnector()]);
      const context: AdapterContext = {
        operationId: "composio-multi-account",
        traceId: "composio-multi-account",
        spaceId: "workspace",
        userId: "user-1",
        signal: new AbortController().signal,
        connectedConnections: [
          {
            id: "connection-personal",
            connectorId: "composio",
            externalId: "github",
            displayName: "Personal",
            providerRef: "ca-personal",
          },
          {
            id: "connection-work",
            connectorId: "composio",
            externalId: "GITHUB",
            displayName: "Work",
            providerRef: "ca-work",
          },
          {
            id: "connection-noauth",
            connectorId: "composio",
            externalId: "GITHUB",
            displayName: "Legacy",
            providerRef: "github",
          },
        ],
      };
      const tools = await connector.discoverTools(context);
      expect(tools.map((tool) => tool.route?.connectionId)).toEqual([
        "connection-personal",
        "connection-work",
      ]);
      expect(composioSdkState.created.map(({ userId }) => userId)).toEqual(["__rakazo_catalog__"]);

      const work = tools[1]!;
      const events = [];
      for await (const event of connector.execute(
        { tool: work.name, route: work.route, args: {}, executionId: "composio-multi-account" },
        context,
      ))
        events.push(event);
      expect(events.map(({ type }) => type)).toEqual(["result"]);
      expect(composioSdkState.executions).toEqual([{ tool: "GITHUB_GET_REPOS", args: {} }]);
      expect(composioSdkState.created.at(-1)).toEqual({
        userId: "user-1",
        config: {
          manageConnections: false,
          sandbox: { enable: false },
          toolkits: ["GITHUB"],
          connectedAccounts: { GITHUB: ["ca-work"] },
        },
      });
    } finally {
      restore();
    }
  });

  describe("a discovery the provider cannot serve", () => {
    const apiError = (status: number | undefined, details?: Record<string, unknown>) =>
      Object.assign(new Error(status ? `${status} refused` : "Request timed out."), {
        status,
        headers: undefined,
        details,
      });
    const discover = () =>
      new ComposioConnector().discoverTools({
        operationId: "composio-unavailable",
        traceId: "composio-unavailable",
        spaceId: "workspace",
        userId: "user-1",
        signal: new AbortController().signal,
        connectedConnections: [
          {
            id: "connection-github",
            connectorId: "composio",
            externalId: "github",
            displayName: "GitHub",
            providerRef: "ca_deleted",
          },
        ],
      });

    afterEach(() => {
      composioSdkState.createThrows = null;
    });

    it("asks for a reconnect when an account it was handed no longer exists", async () => {
      composioSdkState.created.length = 0;
      composioSdkState.sessions.clear();
      const list = composioSdkState.connectedAccounts.list;
      composioSdkState.connectedAccounts.list = async () => {
        throw new Error("list unavailable");
      };
      composioSdkState.createThrows = (config) =>
        config.connectedAccounts
          ? apiError(400, { slug: "ToolRouterV2_InvalidConnectedAccountIds" })
          : undefined;
      try {
        await expect(discover()).resolves.toEqual([]);
        expect(composioSdkState.created).toHaveLength(1);
      } finally {
        composioSdkState.connectedAccounts.list = list;
      }
    });

    it("keeps the accounts the refusal does not name", async () => {
      composioSdkState.created.length = 0;
      composioSdkState.sessions.clear();
      const list = composioSdkState.connectedAccounts.list;
      composioSdkState.connectedAccounts.list = async () => {
        throw new Error("list unavailable");
      };
      composioSdkState.createThrows = (config) =>
        JSON.stringify(config.connectedAccounts ?? {}).includes("ca_deleted")
          ? apiError(400, {
              slug: "ToolRouterV2_InvalidConnectedAccountIds",
              message: "Could not find connected account(s) ca_deleted belonging to user",
            })
          : undefined;
      try {
        const tools = await new ComposioConnector().discoverTools({
          operationId: "composio-unavailable",
          traceId: "composio-unavailable",
          spaceId: "workspace",
          userId: "user-1",
          signal: new AbortController().signal,
          connectedConnections: (
            [
              ["slack", "ca_deleted"],
              ["github", "ca_live"],
            ] as const
          ).map(([externalId, providerRef]) => ({
            id: providerRef,
            connectorId: "composio",
            externalId,
            displayName: externalId,
            providerRef,
          })),
        });
        expect(tools).toContainEqual(expect.objectContaining({ name: "GITHUB_GET_REPOS" }));
        expect(composioSdkState.created.at(-1)?.config.connectedAccounts).toEqual({
          GITHUB: ["ca_live"],
        });
      } finally {
        composioSdkState.connectedAccounts.list = list;
      }
    });

    it("keeps going when the retry names another deleted account", async () => {
      composioSdkState.created.length = 0;
      composioSdkState.sessions.clear();
      const list = composioSdkState.connectedAccounts.list;
      composioSdkState.connectedAccounts.list = async () => {
        throw new Error("list unavailable");
      };
      composioSdkState.createThrows = (config) => {
        const pinned = JSON.stringify(config.connectedAccounts ?? {});
        const deleted = ["ca_gone1", "ca_gone2"].find((id) => pinned.includes(id));
        return deleted
          ? apiError(400, {
              slug: "ToolRouterV2_InvalidConnectedAccountIds",
              message: `Could not find connected account(s) ${deleted} belonging to user`,
            })
          : undefined;
      };
      try {
        const tools = await new ComposioConnector().discoverTools({
          operationId: "composio-unavailable",
          traceId: "composio-unavailable",
          spaceId: "workspace",
          userId: "user-1",
          signal: new AbortController().signal,
          connectedConnections: (
            [
              ["slack", "ca_gone1"],
              ["gmail", "ca_gone2"],
              ["github", "ca_live"],
            ] as const
          ).map(([externalId, providerRef]) => ({
            id: providerRef,
            connectorId: "composio",
            externalId,
            displayName: externalId,
            providerRef,
          })),
        });
        expect(tools).toContainEqual(expect.objectContaining({ name: "GITHUB_GET_REPOS" }));
        expect(composioSdkState.created).toHaveLength(3);
        expect(composioSdkState.created.at(-1)?.config.connectedAccounts).toEqual({
          GITHUB: ["ca_live"],
        });
      } finally {
        composioSdkState.connectedAccounts.list = list;
      }
    });

    it("hides the tools for this turn when the provider times out", async () => {
      composioSdkState.created.length = 0;
      composioSdkState.sessions.clear();
      const restore = stubActiveAccounts(["ca_deleted"]);
      try {
        composioSdkState.createThrows = () => apiError(undefined);
        await expect(discover()).resolves.toEqual([]);
        expect(composioSdkState.created).toHaveLength(1);
      } finally {
        restore();
      }
    });

    it("still fails on any other refusal", async () => {
      composioSdkState.created.length = 0;
      composioSdkState.sessions.clear();
      const restore = stubActiveAccounts(["ca_deleted"]);
      try {
        composioSdkState.createThrows = () => apiError(400, { slug: "Other" });
        await expect(discover()).rejects.toThrow("400 refused");
        expect(composioSdkState.created).toHaveLength(1);
      } finally {
        restore();
      }
    });
  });

  it("runs a live scoped account even when its sibling is no longer active", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    const restore = stubActiveAccounts(["ca_current"]);

    try {
      const connector = new ComposioConnector();
      const context: AdapterContext = {
        operationId: "composio-dead-sibling",
        traceId: "composio-dead-sibling",
        spaceId: "workspace",
        userId: "user-1",
        signal: new AbortController().signal,
        connectedConnections: [
          {
            id: "connection-revoked",
            connectorId: "composio",
            externalId: "github",
            displayName: "GitHub",
            providerRef: "ca_old",
          },
          {
            id: "connection-live",
            connectorId: "composio",
            externalId: "github",
            displayName: "GitHub",
            providerRef: "ca_current",
          },
        ],
      };
      const tools = await connector.discoverTools(context);
      const outcomes = [];
      for (const tool of tools) {
        for await (const event of connector.execute(
          { tool: tool.name, route: tool.route, args: {}, executionId: "composio-dead-sibling" },
          context,
        ))
          outcomes.push(event.type);
      }
      expect(outcomes).toEqual(["error", "result"]);

      expect(composioSdkState.created.at(-1)).toEqual({
        userId: "user-1",
        config: {
          manageConnections: false,
          sandbox: { enable: false },
          toolkits: ["GITHUB"],
          connectedAccounts: { GITHUB: ["ca_current"] },
        },
      });
    } finally {
      restore();
    }
  });

  it.each([
    { tool: "GITHUB_MCP_LIST_REPOS", batch: false, stale: "github", blocked: false },
    { tool: "github_mcp_list_repos", batch: true, stale: "github", blocked: false },
    { tool: "GITHUB_GET_REPOS", batch: false, stale: "github", blocked: true },
    { tool: "GITHUB_GET_REPOS", batch: true, stale: "github", blocked: true },
    { tool: "GITHUB_MCP_LIST_REPOS", batch: false, stale: "github_mcp", blocked: true },
    { tool: "GITHUB_MCP_LIST_REPOS", batch: true, stale: "github_mcp", blocked: true },
  ])("routes overlapping toolkit names: %o", async ({ tool, batch, stale, blocked }) => {
    composioSdkState.created.length = 0;
    composioSdkState.executions.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    const restore = stubActiveAccounts([stale === "github" ? "ca-mcp" : "ca-github"]);
    try {
      const connector = new ComposioConnector();
      const args = batch ? { tools: [{ tool_slug: tool, arguments: {} }] } : {};
      const call = {
        tool: batch ? "COMPOSIO_MULTI_EXECUTE_TOOL" : tool,
        args,
        executionId: "overlapping-toolkits",
      };
      const events: ConnectorEvent[] = [];
      for await (const event of connector.execute(call, {
        operationId: "test",
        traceId: "test",
        spaceId: "workspace",
        userId: "user-1",
        signal: new AbortController().signal,
        connectedConnections: [
          {
            id: "github",
            connectorId: "composio",
            externalId: "github",
            displayName: "GitHub",
            providerRef: "ca-github",
          },
          {
            id: "mcp",
            connectorId: "composio",
            externalId: "GitHub_MCP",
            displayName: "GitHub MCP",
            providerRef: "ca-mcp",
          },
        ],
      }))
        events.push(event);
      expect(events.map((event) => event.type)).toEqual([blocked ? "error" : "result"]);
      expect(composioSdkState.executions).toEqual(blocked ? [] : [{ tool: call.tool, args }]);
      expect(composioSdkState.created.at(-1)?.config).toMatchObject({
        toolkits: [stale === "github" ? "GITHUB_MCP" : "GITHUB"],
        connectedAccounts:
          stale === "github" ? { GITHUB_MCP: ["ca-mcp"] } : { GITHUB: ["ca-github"] },
      });
    } finally {
      restore();
    }
  });

  it("pins a single concrete account without enabling multi-account mode", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    const restore = stubActiveAccounts(["ca-work"]);

    try {
      const connector = new ComposioConnector();
      await connector.discoverTools({
        operationId: "composio-single-account",
        traceId: "composio-single-account",
        spaceId: "workspace",
        userId: "user-1",
        signal: new AbortController().signal,
        connectedConnections: [
          {
            id: "connection-work",
            connectorId: "composio",
            externalId: "gmail",
            displayName: "Work",
            providerRef: "ca-work",
          },
        ],
      });

      expect(composioSdkState.created.at(-1)).toEqual({
        userId: "user-1",
        config: {
          manageConnections: false,
          sandbox: { enable: false },
          toolkits: ["GMAIL"],
          connectedAccounts: { GMAIL: ["ca-work"] },
        },
      });
    } finally {
      restore();
    }
  });

  it("omits connectedAccounts and multiAccount for legacy slug-only refs", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();

    const connector = new ComposioConnector();
    await connector.discoverTools({
      operationId: "composio-legacy-only",
      traceId: "composio-legacy-only",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        {
          id: "connection-legacy",
          connectorId: "composio",
          externalId: "GITHUB",
          displayName: "Legacy",
          providerRef: "github",
        },
        {
          id: "connection-hackernews",
          connectorId: "composio",
          externalId: "hackernews",
          displayName: "Hacker News",
          providerRef: "HACKERNEWS",
        },
      ],
    });

    expect(composioSdkState.created.at(-1)).toEqual({
      userId: "user-1",
      config: {
        manageConnections: false,
        sandbox: { enable: false },
        toolkits: ["GITHUB", "HACKERNEWS"],
      },
    });
  });

  it("uses catalog-canonical toolkit slugs without preloading every tool", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.executions.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();

    const connector = new ComposioConnector();
    const context: AdapterContext = {
      operationId: "composio-canonical-slug",
      traceId: "composio-canonical-slug",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        {
          id: "connection-github",
          connectorId: "composio",
          externalId: "github",
          displayName: "GitHub",
        },
      ],
    };

    await expect(connector.discoverTools(context)).resolves.toContainEqual(
      expect.objectContaining({ name: "GITHUB_GET_REPOS" }),
    );
    expect(
      composioSdkState.created.map(({ userId, config }) => ({
        userId,
        toolkits: config.toolkits,
        sessionPreset: config.sessionPreset,
      })),
    ).toEqual([
      { userId: "__rakazo_catalog__", toolkits: undefined, sessionPreset: undefined },
      { userId: "user-1", toolkits: ["GITHUB"], sessionPreset: undefined },
    ]);

    const events: ConnectorEvent[] = [];
    for await (const event of connector.execute(
      {
        tool: "GITHUB_GET_REPOS",
        args: { owner: "composio" },
        executionId: "composio-canonical-execution",
      },
      context,
    )) {
      events.push(event);
    }
    expect(events).toContainEqual(expect.objectContaining({ type: "result" }));
    expect(composioSdkState.executions).toEqual([
      { tool: "GITHUB_GET_REPOS", args: { owner: "composio" } },
    ]);
    await expect(connector.connectionReady(context, "github")).resolves.toBe(true);
    await expect(connector.connectedAccountId("user-1", "github")).resolves.toBe("ca-github");
  });

  it.each([
    {
      label: "nested arguments",
      item: {
        tool_slug: "DROPBOX_LIST_FILES_IN_FOLDER",
        arguments: { path: "/Invoices", recursive: false },
      },
      expected: { path: "/Invoices", recursive: false },
    },
    {
      label: "path beside an empty arguments object",
      item: {
        tool_slug: "DROPBOX_LIST_FILES_IN_FOLDER",
        path: "/Invoices",
        arguments: {},
      },
      expected: { path: "/Invoices" },
    },
    {
      label: "arguments encoded as a JSON string",
      item: {
        tool_slug: "DROPBOX_LIST_FILES_IN_FOLDER",
        arguments: JSON.stringify({ path: "/Invoices" }),
      },
      expected: { path: "/Invoices" },
    },
  ])(
    "forwards a non-root Dropbox folder path through multi-execute ($label)",
    async ({ item, expected }) => {
      composioSdkState.created.length = 0;
      composioSdkState.executions.length = 0;
      composioSdkState.sessions.clear();
      composioToolkitDirectory.invalidate();

      const connector = new ComposioConnector();
      const context: AdapterContext = {
        operationId: "composio-dropbox-list",
        traceId: "composio-dropbox-list",
        spaceId: "workspace",
        userId: "user-1",
        signal: new AbortController().signal,
        connectedConnections: [
          {
            id: "connection-dropbox",
            connectorId: "composio",
            externalId: "dropbox",
            displayName: "Dropbox",
          },
        ],
      };
      const events: ConnectorEvent[] = [];
      for await (const event of connector.execute(
        {
          tool: "COMPOSIO_MULTI_EXECUTE_TOOL",
          args: {
            tools: [item],
          },
          executionId: "composio-dropbox-list",
        },
        context,
      )) {
        events.push(event);
      }

      expect(events).toContainEqual(expect.objectContaining({ type: "result" }));
      expect(composioSdkState.executions).toEqual([
        { tool: "DROPBOX_LIST_FILES_IN_FOLDER", args: expected },
      ]);
    },
  );

  it.each([
    { label: "an unpinned account", account: "ca-other", executed: [] },
    {
      label: "a pinned account",
      account: "ca-work",
      executed: [
        {
          tool: "DROPBOX_LIST_FILES_IN_FOLDER",
          args: { path: "/Invoices" },
        },
      ],
    },
  ])("runs a nested Dropbox listing only on $label", async ({ account, executed }) => {
    composioSdkState.created.length = 0;
    composioSdkState.executions.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    const restore = stubActiveAccounts(["ca-work"]);

    const events: ConnectorEvent[] = [];
    try {
      const connector = new ComposioConnector();
      for await (const event of connector.execute(
        {
          tool: "COMPOSIO_MULTI_EXECUTE_TOOL",
          args: {
            tools: [
              {
                tool_slug: "DROPBOX_LIST_FILES_IN_FOLDER",
                arguments: { path: "/Invoices" },
                account,
              },
            ],
          },
          executionId: "composio-dropbox-account",
        },
        {
          operationId: "composio-dropbox-account",
          traceId: "composio-dropbox-account",
          spaceId: "workspace",
          userId: "user-1",
          signal: new AbortController().signal,
          connectedConnections: [
            {
              id: "connection-dropbox",
              connectorId: "composio",
              externalId: "dropbox",
              displayName: "Dropbox",
              providerRef: "ca-work",
            },
          ],
        },
      )) {
        events.push(event);
      }
    } finally {
      restore();
    }

    expect(composioSdkState.executions).toEqual(executed);
    expect(events.at(-1)?.type).toBe(executed.length > 0 ? "result" : "error");
  });

  it("keeps mixed multi-execute calls in their original order", () => {
    const createFolder = { tool_slug: "DROPBOX_CREATE_FOLDER", arguments: { path: "/Invoices" } };
    const listFolder = {
      tool_slug: "DROPBOX_LIST_FILES_IN_FOLDER",
      arguments: { path: "/Invoices" },
    };
    const listRepos = { tool_slug: "GITHUB_GET_REPOS", arguments: { owner: "composio" } };

    expect(
      expandComposioMultiExecute("COMPOSIO_MULTI_EXECUTE_TOOL", {
        thought: "check the new folder",
        tools: [createFolder, listFolder, listRepos],
      }),
    ).toEqual([
      {
        tool: "COMPOSIO_MULTI_EXECUTE_TOOL",
        args: { thought: "check the new folder", tools: [createFolder] },
      },
      { tool: "DROPBOX_LIST_FILES_IN_FOLDER", args: { path: "/Invoices" } },
      {
        tool: "COMPOSIO_MULTI_EXECUTE_TOOL",
        args: { thought: "check the new folder", tools: [listRepos] },
      },
    ]);
  });

  it("rejects malformed Dropbox listing arguments instead of listing the root", () => {
    expect(() =>
      expandComposioMultiExecute("COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "DROPBOX_LIST_FILES_IN_FOLDER", arguments: "{not-json" }],
      }),
    ).toThrow("Dropbox folder listing arguments must be a JSON object.");
    expect(
      expandComposioMultiExecute("COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: "DROPBOX_LIST_FOLDERS", arguments: "" }],
      }),
    ).toEqual([{ tool: "DROPBOX_LIST_FOLDERS", args: {} }]);
  });

  it("keeps every execution log id when a batch is split", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.executions.length = 0;
    composioSdkState.sessions.clear();
    composioSdkState.logIds = ["log-create", "log-list"];
    composioToolkitDirectory.invalidate();
    composioSdkState.executeResult = { data: { ok: true }, error: null };

    const connector = new ComposioConnector();
    const context: AdapterContext = {
      operationId: "composio-dropbox-logs",
      traceId: "composio-dropbox-logs",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        {
          id: "connection-dropbox",
          connectorId: "composio",
          externalId: "dropbox",
          displayName: "Dropbox",
        },
      ],
    };
    const events: ConnectorEvent[] = [];
    try {
      for await (const event of connector.execute(
        {
          tool: "COMPOSIO_MULTI_EXECUTE_TOOL",
          args: {
            tools: [
              { tool_slug: "DROPBOX_CREATE_FOLDER", arguments: { path: "/Invoices" } },
              { tool_slug: "DROPBOX_LIST_FILES_IN_FOLDER", arguments: { path: "/Invoices" } },
            ],
          },
          executionId: "composio-dropbox-logs",
        },
        context,
      )) {
        events.push(event);
      }
    } finally {
      composioSdkState.executeResult = null;
      composioSdkState.logIds = null;
    }

    const result = events.find((event) => event.type === "result");
    expect(result && result.type === "result" ? collectLogIds(result.data) : []).toEqual([
      "log-create",
      "log-list",
    ]);
    expect(composioSdkState.executions.map((execution) => execution.tool)).toEqual([
      "COMPOSIO_MULTI_EXECUTE_TOOL",
      "DROPBOX_LIST_FILES_IN_FOLDER",
    ]);
  });

  it("keeps earlier log ids when a later split call fails", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.executions.length = 0;
    composioSdkState.sessions.clear();
    composioSdkState.logIds = ["log-create", "log-list"];
    composioSdkState.failTools = ["DROPBOX_LIST_FILES_IN_FOLDER"];
    composioToolkitDirectory.invalidate();
    composioSdkState.executeResult = { data: { ok: true }, error: null };

    const connector = new ComposioConnector();
    const context: AdapterContext = {
      operationId: "composio-dropbox-partial",
      traceId: "composio-dropbox-partial",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        {
          id: "connection-dropbox",
          connectorId: "composio",
          externalId: "dropbox",
          displayName: "Dropbox",
        },
      ],
    };
    const events: ConnectorEvent[] = [];
    try {
      for await (const event of connector.execute(
        {
          tool: "COMPOSIO_MULTI_EXECUTE_TOOL",
          args: {
            tools: [
              { tool_slug: "DROPBOX_CREATE_FOLDER", arguments: { path: "/Invoices" } },
              { tool_slug: "DROPBOX_LIST_FILES_IN_FOLDER", arguments: { path: "/Invoices" } },
            ],
          },
          executionId: "composio-dropbox-partial",
        },
        context,
      )) {
        events.push(event);
      }
    } finally {
      composioSdkState.executeResult = null;
      composioSdkState.logIds = null;
      composioSdkState.failTools = null;
    }

    expect(events).toEqual([
      { type: "error", reason: "tool_error", message: "listing failed", logIds: ["log-create"] },
    ]);
  });

  it("emits each failed tool's error from a failed batch", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.executions.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    composioSdkState.executeResult = {
      data: {
        results: [
          {
            tool_slug: "GITHUB_GET_REPOS",
            error:
              'Repository not found. access_token="opaque-access-value" client_secret: "opaque-client-secret" api_key=opaque-api-key password=opaque-password',
            response: { successful: false },
          },
        ],
      },
      error: "1 out of 1 tools failed",
    };

    const connector = new ComposioConnector();
    const context: AdapterContext = {
      operationId: "composio-batch-failure",
      traceId: "composio-batch-failure",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        {
          id: "connection-github",
          connectorId: "composio",
          externalId: "github",
          displayName: "GitHub",
        },
      ],
    };

    const events: ConnectorEvent[] = [];
    try {
      for await (const event of connector.execute(
        { tool: "COMPOSIO_MULTI_EXECUTE_TOOL", args: {}, executionId: "composio-batch-failure" },
        context,
      )) {
        events.push(event);
      }
    } finally {
      composioSdkState.executeResult = null;
    }
    expect(events).toEqual([
      {
        type: "error",
        reason: "tool_error",
        message:
          '1 out of 1 tools failed: GITHUB_GET_REPOS: Repository not found. access_token="[redacted]" client_secret: "[redacted]" api_key="[redacted]" password="[redacted]"',
      },
    ]);
  });

  it("says which shared-access permission a refused mailbox call lacks", async () => {
    composioSdkState.executions.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    composioSdkState.executeResult = {
      data: {},
      error:
        "Access denied: delegated access to another mailbox requires Mail.Read.Shared or Mail.ReadBasic.Shared",
      resultType: "failed",
    };

    const connector = new ComposioConnector();
    const context: AdapterContext = {
      operationId: "composio-shared-scope",
      traceId: "composio-shared-scope",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        {
          id: "connection-mail",
          connectorId: "composio",
          externalId: "outlook",
          displayName: "Mail",
        },
      ],
    };

    const events: ConnectorEvent[] = [];
    try {
      for await (const event of connector.execute(
        {
          tool: "OUTLOOK_LIST_MESSAGES",
          args: { user_id: "shared@example.test" },
          executionId: "composio-shared-scope",
        },
        context,
      )) {
        events.push(event);
      }
    } finally {
      composioSdkState.executeResult = null;
    }
    expect(events).toEqual([
      {
        type: "error",
        reason: "permission_denied",
        message:
          "Access denied: delegated access to another mailbox requires Mail.Read.Shared or Mail.ReadBasic.Shared. This call needs the Mail.Read.Shared permission; reconnect if the connection was made before it was added.",
      },
    ]);
  });

  it("adds the shared-access hint when the provider throws the refusal", async () => {
    composioSdkState.executions.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    composioSdkState.executeThrows = "Access denied: requires Mail.Send.Shared";

    const connector = new ComposioConnector();
    const context: AdapterContext = {
      operationId: "composio-shared-scope-thrown",
      traceId: "composio-shared-scope-thrown",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        {
          id: "connection-mail",
          connectorId: "composio",
          externalId: "outlook",
          displayName: "Mail",
        },
      ],
    };

    const events: ConnectorEvent[] = [];
    try {
      for await (const event of connector.execute(
        {
          tool: "OUTLOOK_SEND_EMAIL",
          args: { user_id: "shared@example.test" },
          executionId: "composio-shared-scope-thrown",
        },
        context,
      )) {
        events.push(event);
      }
    } finally {
      composioSdkState.executeThrows = null;
    }
    expect(events).toEqual([
      {
        type: "error",
        reason: "permission_denied",
        message: expect.stringContaining("This call needs the Mail.Send.Shared permission;"),
      },
    ]);
  });

  it("leaves other refusals as the provider worded them", () => {
    expect(withSharedAccessHint("Access denied")).toBe("Access denied");
    expect(withSharedAccessHint("Shared folder not found")).toBe("Shared folder not found");
    for (const message of [
      "Not Found: repository Contoso.Shared does not exist",
      "File Report.Shared.docx not found",
      "File Mail.Read.Shared.docx not found",
    ]) {
      expect(withSharedAccessHint(message)).toBe(message);
    }
  });

  it("ends a Google refusal with what fixes it, and leaves unexplained ones alone", () => {
    expect(
      withRecoveryHint(
        "Gmail API has not been used in project 123 before or it is disabled. (SERVICE_DISABLED)",
      ),
    ).toBe(
      "Gmail API has not been used in project 123 before or it is disabled. (SERVICE_DISABLED). This API is turned off in the Google Cloud project the connection uses; turn it on there. Reconnecting will not help.",
    );
    expect(withRecoveryHint("Access denied")).toBe("Access denied");
  });

  it("names the permission when it ends a sentence or sits in a list", () => {
    expect(
      withSharedAccessHint("Needs Calendars.ReadWrite.Shared, or Calendars.Read.Shared."),
    ).toContain("This call needs the Calendars.ReadWrite.Shared permission;");
  });

  it("ends the message cleanly before the hint, however it was punctuated", () => {
    const hinted = withSharedAccessHint(`requires Mail.Read.Shared.. \t\n`);
    expect(hinted.startsWith("requires Mail.Read.Shared. This call needs")).toBe(true);
    const long = `requires Mail.Read.Shared${"\t".repeat(100_000)}`;
    expect(withSharedAccessHint(long)).toBe(
      "requires Mail.Read.Shared. This call needs the Mail.Read.Shared permission; reconnect if the connection was made before it was added.",
    );
  });

  it("reports a call the provider marked failed even when its error text is empty", async () => {
    composioSdkState.executions.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    composioSdkState.executeResult = { data: {}, error: null, resultType: "failed" };

    const connector = new ComposioConnector();
    const context: AdapterContext = {
      operationId: "composio-failed-without-error",
      traceId: "composio-failed-without-error",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        {
          id: "connection-github",
          connectorId: "composio",
          externalId: "github",
          displayName: "GitHub",
        },
      ],
    };

    const events: ConnectorEvent[] = [];
    try {
      for await (const event of connector.execute(
        { tool: "GITHUB_GET_REPOS", args: {}, executionId: "composio-failed-without-error" },
        context,
      )) {
        events.push(event);
      }
    } finally {
      composioSdkState.executeResult = null;
    }
    expect(events).toEqual([
      { type: "error", reason: "tool_error", message: "GITHUB_GET_REPOS failed" },
    ]);
  });

  it("redacts credential values in successful tool results without dropping the payload", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.executions.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    composioSdkState.executeResult = {
      data: {
        body: "Reset your password: hunter2 today",
        quoted: 'cfg password="x"',
        secret: { a: 1 },
        has_password: true,
        flag: "has_password: true",
        joined: "password=p@ss;word",
        escaped: 'note password="p\\"secret" tail',
        meta: { name: "ada", api_key: "live-key-value" },
        lookup_ak_ABC123: "first",
        lookup_ak_DEF456: "second",
        COMPOSIO_API_KEY: "plain-secret-value",
        id: 1,
      },
      error: null,
    };

    const connector = new ComposioConnector();
    const context: AdapterContext = {
      operationId: "composio-payload-redaction",
      traceId: "composio-payload-redaction",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
      connectedConnections: [
        {
          id: "connection-github",
          connectorId: "composio",
          externalId: "github",
          displayName: "GitHub",
        },
      ],
    };

    const events: ConnectorEvent[] = [];
    try {
      for await (const event of connector.execute(
        { tool: "GITHUB_GET_REPOS", args: {}, executionId: "composio-payload-redaction" },
        context,
      )) {
        events.push(event);
      }
    } finally {
      composioSdkState.executeResult = null;
    }

    expect(events).toEqual([
      {
        type: "result",
        data: {
          data: {
            body: 'Reset your password: "[redacted]" today',
            quoted: 'cfg password="[redacted]"',
            secret: "[redacted]",
            has_password: true,
            flag: "has_password: true",
            joined: 'password="[redacted]"',
            escaped: 'note password="[redacted]" tail',
            meta: { name: "ada", api_key: "[redacted]" },
            "lookup_[redacted]": "first",
            "lookup_[redacted]~2": "second",
            COMPOSIO_API_KEY: "[redacted]",
            id: 1,
          },
          logId: "log-github",
        },
      },
    ]);
  });

  it("resolves connection-request ids to connected-account ids and skips sibling refs", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.sessions.clear();
    composioToolkitDirectory.invalidate();
    composioSdkState.connectedAccounts.list = async () => ({
      items: [{ id: "ca-personal" }, { id: "ca-work" }],
    });
    composioSdkState.connectedAccounts.waitForConnection = async (id: string) => {
      if (id === "req-work") return { id: "ca-work" };
      if (id === "req-missing") throw new Error("timeout");
      return { id: `resolved-${id}` };
    };

    const connector = new ComposioConnector();
    await expect(
      connector.resolveConnectedAccountId("user-1", "gmail", "req-work", ["ca-personal"]),
    ).resolves.toBe("ca-work");
    await expect(
      connector.resolveConnectedAccountId("user-1", "gmail", "gmail", ["ca-personal"]),
    ).resolves.toBe("ca-work");
    await expect(
      connector.resolveConnectedAccountId("user-1", "gmail", "req-missing", [
        "ca-personal",
        "ca-work",
      ]),
    ).resolves.toBeUndefined();
  });

  it("cancels pending authorization requests by request id without waiting", async () => {
    const deleted: string[] = [];
    const waited: string[] = [];
    composioSdkState.connectedAccounts.waitForConnection = async (id: string) => {
      waited.push(id);
      throw new Error(`should not wait for ${id}`);
    };
    composioSdkState.connectedAccounts.delete = async (id: string) => {
      deleted.push(id);
    };
    const connector = new ComposioConnector();
    await connector.cancelAuthorizationRequest("req-pending-1", {
      operationId: "test",
      traceId: "test",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
    });
    expect(waited).toEqual([]);
    expect(deleted).toEqual(["req-pending-1"]);
  });

  it.each([{ status: 404 }, { statusCode: 404 }])(
    "ignores missing authorization requests during cancellation (%o)",
    async (notFound) => {
      composioSdkState.connectedAccounts.delete = async () => {
        throw Object.assign(new Error("not found"), notFound);
      };
      const connector = new ComposioConnector();

      await expect(
        connector.cancelAuthorizationRequest("req-missing", {
          operationId: "test",
          traceId: "test",
          spaceId: "workspace",
          userId: "user-1",
          signal: new AbortController().signal,
        }),
      ).resolves.toBeUndefined();
    },
  );

  it("surfaces authorization cancellation failures for router fallback", async () => {
    composioSdkState.connectedAccounts.delete = async () => {
      throw Object.assign(new Error("service unavailable"), { status: 503 });
    };
    const connector = new ComposioConnector();

    await expect(
      connector.cancelAuthorizationRequest("req-pending-1", {
        operationId: "test",
        traceId: "test",
        spaceId: "workspace",
        userId: "user-1",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("service unavailable");
  });

  it("resolves authorization-request ids before deleting on revoke", async () => {
    const deleted: string[] = [];
    const waited: string[] = [];
    composioSdkState.connectedAccounts.list = async () => ({ items: [] });
    composioSdkState.connectedAccounts.waitForConnection = async (id: string) => {
      waited.push(id);
      return { id: `ca-from-${id}` };
    };
    composioSdkState.connectedAccounts.delete = async (id: string) => {
      deleted.push(id);
    };
    const connector = new ComposioConnector();
    await connector.revoke("req-oauth-1", {
      operationId: "test",
      traceId: "test",
      spaceId: "workspace",
      userId: "user-1",
      signal: new AbortController().signal,
    });
    expect(waited).toEqual(["req-oauth-1"]);
    expect(deleted).toEqual(["ca-from-req-oauth-1"]);
  });

  it("uses Composio slug casing when the toolkit directory is unavailable", async () => {
    composioSdkState.created.length = 0;
    composioSdkState.sessions.clear();
    composioSdkState.directoryFails = true;
    composioToolkitDirectory.invalidate();

    try {
      const connector = new ComposioConnector();
      const context = {
        operationId: "composio-directory-fallback",
        traceId: "composio-directory-fallback",
        spaceId: "workspace",
        userId: "user-1",
        signal: new AbortController().signal,
        connectedConnections: [
          {
            id: "connection-github",
            connectorId: "composio",
            externalId: "github",
            displayName: "GitHub",
          },
        ],
      } satisfies AdapterContext;

      await expect(connector.discoverTools(context)).resolves.toContainEqual(
        expect.objectContaining({ name: "GITHUB_GET_REPOS" }),
      );
      expect(composioSdkState.created.at(-1)?.config.toolkits).toEqual(["GITHUB"]);
    } finally {
      composioSdkState.directoryFails = false;
      composioToolkitDirectory.invalidate();
    }
  });

  it("merges live Composio slugs onto pending DB plugin rows", () => {
    const merged = mergeConnectedPlugins(
      [
        { provider: "github", displayName: "GitHub", status: "connected" },
        { provider: "gmail", displayName: "Gmail", status: "pending" },
        { provider: "linear", displayName: "Linear", status: "revoked" },
      ],
      ["gmail", "github", "notion"],
    );
    expect(merged).toEqual([
      { provider: "github", displayName: "GitHub" },
      { provider: "gmail", displayName: "Gmail" },
    ]);
  });

  it("reconciles Composio slugs without case sensitivity", () => {
    expect(
      mergeConnectedPlugins(
        [{ provider: "github", displayName: "GitHub", status: "pending" }],
        ["GITHUB"],
      ),
    ).toEqual([{ provider: "github", displayName: "GitHub" }]);
    expect(
      planLiveConnectionSync(
        [{ id: "row-gh", provider: "github", status: "pending", displayName: "GitHub" }],
        ["GITHUB"],
      ),
    ).toEqual({ connectIds: ["row-gh"], revokeIds: [] });
  });

  it("connects the attempt whose own account is signed in, not an earlier abandoned one", () => {
    const attempt = (id: string, providerRef: string | null, minutesAgo: number) => ({
      id,
      provider: "gmail",
      status: "pending",
      displayName: "Gmail",
      providerRef,
      updatedAt: new Date(Date.UTC(2026, 0, 1, 12, -minutesAgo)),
    });
    const now = Date.UTC(2026, 0, 1, 12);
    const rows = [attempt("first", "ca_expired", 30), attempt("retry", "ca_live", 20)];
    expect(planLiveConnectionSync(rows, ["gmail"], now, ["ca_live"])).toEqual({
      connectIds: ["retry"],
      revokeIds: ["first"],
    });
    // The person finished the first page after starting a second.
    expect(planLiveConnectionSync(rows, ["gmail"], now, ["ca_expired"]).connectIds).toEqual([
      "first",
    ]);
    // Without the account list, the latest attempt is the likelier one.
    expect(planLiveConnectionSync(rows, ["gmail"], now).connectIds).toEqual(["retry"]);
    // The live account belongs to neither attempt, so neither row may claim it.
    expect(planLiveConnectionSync(rows, ["gmail"], now, ["ca_other"]).connectIds).toEqual([]);
    // Beside a connected account, an attempt past the authorization window is cleared, and
    // one whose own sign-in finished is connected as another account.
    const beside = [{ ...attempt("done", "ca_live", 60), status: "connected" }];
    expect(
      planLiveConnectionSync([...beside, attempt("stale", "ca_expired", 30)], ["gmail"], now, [
        "ca_live",
      ]).revokeIds,
    ).toEqual(["stale"]);
    expect(
      planLiveConnectionSync([...beside, attempt("second", "ca_second", 30)], ["gmail"], now, [
        "ca_live",
        "ca_second",
      ]),
    ).toEqual({ connectIds: ["second"], revokeIds: [] });
    // A row saved before its sign-in answered holds no account and is still recovered.
    expect(
      planLiveConnectionSync([attempt("first", null, 30)], ["gmail"], now, ["ca_other"]).connectIds,
    ).toEqual(["first"]);
  });

  it("only fetches live Composio slugs when a Rakazo row is still pending or errored", () => {
    expect(needsLivePluginSync([{ status: "connected" }, { status: "revoked" }])).toBe(false);
    expect(needsLivePluginSync([{ status: "pending" }])).toBe(true);
    expect(needsLivePluginSync([{ status: "error" }])).toBe(true);
  });

  it("keeps DB-connected plugins when live Composio listing is empty", () => {
    expect(
      mergeConnectedPlugins(
        [{ provider: "github", displayName: "GitHub", status: "connected" }],
        [],
      ),
    ).toEqual([{ provider: "github", displayName: "GitHub" }]);
  });

  it("plans DB sync when Composio is connected but Rakazo is still pending", () => {
    expect(
      planLiveConnectionSync(
        [
          { id: "row-gmail", provider: "gmail", status: "pending", displayName: "Gmail" },
          { id: "row-gh", provider: "github", status: "connected", displayName: "GitHub" },
        ],
        ["gmail", "slack"],
      ),
    ).toEqual({
      connectIds: ["row-gmail"],
      revokeIds: [],
    });
  });

  it("reconnects existing error rows instead of inserting duplicates", () => {
    expect(
      planLiveConnectionSync(
        [
          { id: "row-err", provider: "gmail", status: "error", displayName: "Gmail" },
          { id: "row-old", provider: "slack", status: "revoked", displayName: "Slack" },
          { id: "row-gh", provider: "github", status: "connected", displayName: "GitHub" },
        ],
        ["gmail", "slack", "github", "slack"],
      ),
    ).toEqual({
      connectIds: ["row-err"],
      revokeIds: [],
    });
  });

  it("does not revive a revoked sibling when a live row shares the provider slug", () => {
    expect(
      planLiveConnectionSync(
        [
          { id: "row-old", provider: "gmail", status: "revoked", displayName: "Gmail" },
          { id: "row-live", provider: "gmail", status: "connected", displayName: "Gmail" },
        ],
        ["gmail"],
      ),
    ).toEqual({ connectIds: [], revokeIds: [] });
    expect(
      pickReusableConnection([
        { id: "row-old", status: "revoked" },
        { id: "row-live", status: "connected" },
      ]),
    ).toBeUndefined();
    expect(pickReusableConnection([{ id: "row-old", status: "revoked" }])).toEqual({
      id: "row-old",
      status: "revoked",
    });
  });

  it("revokes abandoned pending or error rows after a successful live listing", () => {
    expect(
      planLiveConnectionSync(
        [
          { id: "row-gmail", provider: "gmail", status: "pending", displayName: "Gmail" },
          { id: "row-dup", provider: "gmail", status: "pending", displayName: "Gmail" },
          { id: "row-err", provider: "slack", status: "error", displayName: "Slack" },
          { id: "row-gh", provider: "github", status: "connected", displayName: "GitHub" },
        ],
        ["gmail"],
      ),
    ).toEqual({
      connectIds: ["row-gmail"],
      revokeIds: ["row-dup", "row-err"],
    });
  });

  it("leaves a sign-in that may still be open in the browser, and revokes it once it has expired", () => {
    const now = Date.parse("2026-01-01T12:00:00Z");
    const began = (minutesAgo: number) => new Date(now - minutesAgo * 60_000);
    const rows = [
      {
        id: "row-open",
        provider: "slack",
        status: "pending",
        displayName: "Slack",
        updatedAt: began(3),
      },
      {
        id: "row-expired",
        provider: "outlook",
        status: "pending",
        displayName: "Outlook",
        updatedAt: began(AUTHORIZATION_WINDOW_MS / 60_000),
      },
      {
        id: "row-failed",
        provider: "gmail",
        status: "error",
        displayName: "Gmail",
        updatedAt: began(3),
      },
    ];
    expect(planLiveConnectionSync(rows, [], now)).toEqual({
      connectIds: [],
      revokeIds: ["row-expired", "row-failed"],
    });
    // Finished meanwhile: the same row connects.
    expect(planLiveConnectionSync(rows, ["slack"], now).connectIds).toEqual(["row-open"]);
  });

  it("clears failed additional-account error rows while keeping in-flight pendings", () => {
    expect(
      planLiveConnectionSync(
        [
          { id: "row-gmail", provider: "gmail", status: "connected", displayName: "Personal" },
          { id: "row-work", provider: "gmail", status: "pending", displayName: "Work" },
          { id: "row-fail", provider: "gmail", status: "error", displayName: "Gmail" },
          { id: "row-err", provider: "slack", status: "error", displayName: "Slack" },
        ],
        ["gmail"],
      ),
    ).toEqual({
      connectIds: [],
      revokeIds: ["row-fail", "row-err"],
    });
  });

  it("keeps an in-flight additional account when the provider is already connected", () => {
    expect(
      planLiveConnectionSync(
        [
          { id: "row-gmail", provider: "gmail", status: "connected", displayName: "Personal" },
          { id: "row-work", provider: "gmail", status: "pending", displayName: "Work" },
          { id: "row-err", provider: "slack", status: "error", displayName: "Slack" },
        ],
        ["gmail"],
      ),
    ).toEqual({
      connectIds: [],
      revokeIds: ["row-err"],
    });
  });

  it("names the business-only messaging toolkit for what it signs in to", () => {
    expect(toolkitDisplayName({ slug: "WHATSAPP", name: "WhatsApp" })).toBe("WhatsApp Business");
    expect(toolkitDisplayName({ slug: "GITHUB", name: "GitHub" })).toBe("GitHub");
    expect(toolkitDisplayName({ slug: "constructor", name: "Constructor" })).toBe("Constructor");
  });

  it("filters the catalog by name or slug", () => {
    const items = [
      { slug: "github", name: "GitHub", logo: null, connected: false, noAuth: false },
      { slug: "hackernews", name: "Hacker News", logo: null, connected: false, noAuth: true },
    ];
    expect(filterCatalog(items, "hacker").map((item) => item.slug)).toEqual(["hackernews"]);
  });
});

describe("Composio during pnpm test", () => {
  it("does not construct a live Platform client under Vitest", () => {
    expect(process.env.VITEST).toBeTruthy();
    expect(isComposioEnabled("ck_must_not_call_live")).toBe(false);
  });

  it.each(["0", "false"])("does not treat VITEST=%s as an active test runner", (value) => {
    vi.stubEnv("VITEST", value);
    expect(isComposioEnabled("ck_configured")).toBe(true);
    vi.unstubAllEnvs();
  });
});
