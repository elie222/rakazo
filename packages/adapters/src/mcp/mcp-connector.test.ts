import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  InvalidClientMetadataError,
  ServerError,
  TooManyRequestsError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { deferred, flush } from "@rakazo/core/test-async";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ConnectorRegistry } from "../integrations/connector-registry.js";
import { InstalledConnectorProvider } from "../integrations/installed-connectors.js";
import { IntegrationProviderSettings } from "../integrations/integration-provider-settings.js";
import { InMemoryRealtimeFanout } from "../notifications/realtime.js";
import { InfisicalSecretStore } from "../providers/secret-store/infisical/infisical-secret-store.js";
import { checkRoutineWatch, validateRoutineWatch } from "../routines/routine-watch.js";
import { migrateSecrets } from "../secrets/secret-migration.js";
import { ComposedSecretStore } from "../secrets/secret-store-factory.js";
import { infisicalFake } from "../secrets/secret-store-fake.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { CATALOG_EXECUTE, CATALOG_LOAD, DIRECT_TOOL_LIMIT } from "../tools/lazy-tool-catalog.js";
import { MCP_CLOSE_TIMEOUT_MS } from "./mcp-close.js";
import { DEFAULT_MCP_STDIO_IDLE_MS, McpConnector } from "./mcp-connector.js";
import * as installer from "./mcp-package-installer.js";
import type * as reconnectCard from "./mcp-reconnect-card.js";
import { reportExpiredMcpSignIn } from "./mcp-reconnect-card.js";
import { needsMcpOAuthClient } from "./mcp-server-health.js";
import { allowlistDrift } from "./mcp-tool-permissions.js";
import { McpSession } from "./mcp-transport.js";
import type { McpOAuthBroker, OAuthMaterial } from "./oauth/mcp-oauth.js";
import { McpOAuthBroker as RealMcpOAuthBroker, StoredMcpOAuthProvider } from "./oauth/mcp-oauth.js";
import { MCP_TOOL_TIMEOUT_MS } from "./remote-mcp.js";
import { McpSessions } from "./sessions/mcp-sessions.js";

vi.mock("./mcp-reconnect-card.js", async (original) => ({
  ...(await original<typeof reconnectCard>()),
  reportExpiredMcpSignIn: vi.fn(async () => undefined),
}));

// No server is shared with every agent, so only assignments reach a bot.
const NO_SHARED_SERVERS = { findMany: async () => [], findFirst: async () => null };

afterEach(() => vi.unstubAllGlobals());

/** Discovery of a failed server offers only its stand-in "unavailable" tool. */
const unavailableOnly = (slug = "demo") => [
  expect.objectContaining({
    name: `mcp__${slug}__unavailable`,
    route: expect.objectContaining({ toolName: "__rakazo_unavailable" }),
  }),
];

const SERVER = {
  id: "server-1",
  slug: "demo",
  transport: "streamable_http",
  endpoint: "https://mcp.example.test/mcp",
  secretId: null,
  args: [],
  revision: 1,
};

const ASSIGNMENT = {
  botId: "bot-1",
  serverId: "server-1",
  spaceId: "w1",
  userId: "u1",
  allowAllTools: true,
  allowedTools: [] as string[],
  server: SERVER,
};

const TEST_NETWORK = {
  // Read the global per call so a fetch stubbed after construction still wins.
  fetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init),
  resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
};

function logicalHref(input: string | URL | Request, init?: RequestInit): string {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? String(input) : input.url,
  );
  const host = new Headers(input instanceof Request ? input.headers : init?.headers).get("host");
  if (host) url.host = host;
  return url.href;
}

function mcpFetch(
  state: {
    failNext: boolean;
    initializations: number;
    serverName?: string;
    /** Tool requests to answer 404, as a server that expired the session. */
    sessionNotFound?: number;
    /** Overrides the 404 with another rejection, e.g. the SDK's 400 after a restart. */
    sessionNotFoundResponse?: { status: number; body: string };
    rejectedRequests?: string[];
    headers?: Record<string, string>[];
    tools?: Array<{
      name: string;
      description?: string;
      outputSchema?: Record<string, unknown>;
      inputSchema: Record<string, unknown>;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    }>;
    calls?: string[];
    toolResult?: (name: string | undefined, args: unknown) => unknown;
    /** Answer tool calls with a JSON-RPC error, as a server whose tool failed. */
    rpcError?: boolean | string;
    /** Hold tool calls until the request is aborted, as a slow tool. */
    holdCalls?: boolean;
    /** `tools/list` requests received. */
    lists?: number;
    /** The listing's `ttlMs` freshness hint; 0 makes every use list again. */
    ttlMs?: number;
    /** Send `tools/list_changed` ahead of the next tool call's result. */
    announceListChanged?: boolean;
    /** Custom `tools/call` result payload. */
    callResult?: Record<string, unknown>;
  },
  expectedUrl = "https://mcp.example.test/mcp",
) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    state.headers?.push(Object.fromEntries(request.headers.entries()));
    if (logicalHref(input, init) !== expectedUrl)
      throw new Error(`Unexpected request: ${logicalHref(input, init)}`);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (state.failNext) return new Response("boom", { status: 500 });
    const message = JSON.parse(await request.text()) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: unknown };
    };
    if (
      (message.method === "tools/call" || message.method === "tools/list") &&
      state.sessionNotFound
    ) {
      state.sessionNotFound -= 1;
      state.rejectedRequests?.push(message.method);
      const rejection = state.sessionNotFoundResponse ?? { status: 404, body: "Session not found" };
      return new Response(rejection.body, { status: rejection.status });
    }
    if (message.method === "initialize") {
      state.initializations += 1;
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: state.serverName ?? "test", version: "1" },
        },
      });
    }
    if (message.method === "tools/list") {
      state.lists = (state.lists ?? 0) + 1;
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: state.tools ?? [{ name: "echo", inputSchema: { type: "object" } }],
          ...(state.ttlMs === undefined ? {} : { ttlMs: state.ttlMs }),
        },
      });
    }
    if (message.method === "tools/call") {
      if (message.params?.name) state.calls?.push(message.params.name);
      if (state.holdCalls)
        return new Promise<Response>((_, reject) => {
          const signal = request.signal;
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      if (state.rpcError)
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32603,
            message: typeof state.rpcError === "string" ? state.rpcError : "upstream failed",
          },
        });
      const reply = {
        jsonrpc: "2.0",
        id: message.id,
        result: state.toolResult?.(message.params?.name, message.params?.arguments) ??
          state.callResult ?? {
            content: [{ type: "text", text: "ok" }],
          },
      };
      if (!state.announceListChanged) return Response.json(reply);
      state.announceListChanged = false;
      const changed = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
      return new Response(
        `event: message\ndata: ${JSON.stringify(changed)}\n\nevent: message\ndata: ${JSON.stringify(reply)}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response(null, { status: 202 });
  });
}

describe("MCP connector session cache", () => {
  it("reads an app's view again when a request-mode server forgot the session", async () => {
    const callResult = {
      content: [
        { type: "text", text: '{"high":23}' },
        { type: "text", text: "Sunny" },
      ],
      structuredContent: { high: 23 },
    };
    const state = { failNext: false, initializations: 0, callResult };
    const legacy = mcpFetch(state);
    let reads = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const message = init?.method === "POST" ? await new Response(init.body).json() : undefined;
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
      if (message?.method === "server/discover")
        return reply({ supportedVersions: ["2026-07-28"] });
      if (message?.method !== "resources/read") return legacy(input, init);
      reads += 1;
      if (reads === 1) return new Response("Session not found", { status: 404 });
      return reply({
        contents: [{ uri: "ui://demo/view", mimeType: "text/html;profile=mcp-app", text: "<p/>" }],
      });
    });
    const prisma = {
      spacePolicy: { findUnique: async () => null },
      mcpServer: NO_SHARED_SERVERS,
      botMcpServer: { findFirst: vi.fn(async () => ASSIGNMENT) },
    };
    const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
    try {
      const events: unknown[] = [];
      for await (const event of connector.execute(
        {
          tool: "mcp__demo__echo",
          args: {},
          withApp: true,
          route: {
            connectorId: "mcp",
            resourceId: SERVER.id,
            toolName: "echo",
            appResourceUri: "ui://demo/view",
          },
        } as never,
        {
          spaceId: "w1",
          userId: "u1",
          botId: "bot-1",
          signal: new AbortController().signal,
        } as never,
      ))
        events.push(event);
      expect(events).toMatchObject([
        { type: "result", data: { ...callResult, content: [{ type: "text", text: "Sunny" }] } },
        {
          type: "app",
          app: {
            result: {
              content: [{ text: null }, { text: "Sunny" }],
              structuredContent: { high: 23 },
            },
          },
        },
      ]);
      expect(state.initializations).toBe(2);
    } finally {
      await connector.close();
    }
  });

  it.each([
    "revision",
    "discovery failure",
    "call failure",
    "expired listing",
    "expired call",
  ] as const)("does not let a stuck close block %s or the next session", async (scenario) => {
    vi.useFakeTimers();
    const state = { failNext: false, initializations: 0, sessionNotFound: 0, ttlMs: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const assignment = { ...ASSIGNMENT, server: { ...SERVER } };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
    };
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
    const execute = async () => {
      const events: unknown[] = [];
      for await (const event of connector.execute(
        {
          tool: "mcp__demo__echo",
          args: {},
          route: { connectorId: "mcp", resourceId: SERVER.id, toolName: "echo" },
        } as never,
        context,
      ))
        events.push(event);
      return events;
    };
    let close: ReturnType<typeof vi.spyOn> | undefined;
    try {
      expect(await connector.discoverTools(context)).toMatchObject([{ name: "mcp__demo__echo" }]);
      close = vi
        .spyOn(McpSession.prototype, "close")
        .mockImplementationOnce(() => new Promise(() => {}));
      if (scenario === "revision") assignment.server.revision += 1;
      else if (scenario.startsWith("expired")) state.sessionNotFound = 1;
      else state.failNext = true;
      const result = scenario.includes("call") ? execute() : connector.discoverTools(context);
      await vi.advanceTimersByTimeAsync(MCP_CLOSE_TIMEOUT_MS);
      if (scenario === "call failure") expect(await result).toMatchObject([{ type: "error" }]);
      else if (scenario === "discovery failure") expect(await result).toEqual(unavailableOnly());
      else if (scenario === "expired call")
        expect(await result).toMatchObject([{ type: "result" }]);
      else expect(await result).toMatchObject([{ name: "mcp__demo__echo" }]);
      expect(close).toHaveBeenCalled();
      state.failNext = false;
      expect(await execute()).toMatchObject([{ type: "result" }]);
      expect(state.initializations).toBe(2);
    } finally {
      close?.mockRestore();
      await connector.close();
      vi.useRealTimers();
    }
  });

  it.each([
    { repeated: false, rejectSetup: false, lostSessions: 0, replaceDuringRead: true },
    { repeated: false, rejectSetup: false, lostSessions: 0 },
    { repeated: true, rejectSetup: false, lostSessions: 0 },
    { repeated: false, rejectSetup: true, lostSessions: 0 },
    { repeated: true, rejectSetup: true, lostSessions: 0 },
    { repeated: false, rejectSetup: false, lostSessions: 1 },
    { repeated: false, rejectSetup: true, lostSessions: 1 },
    { repeated: false, rejectSetup: false, lostSessions: 2 },
  ])(
    "retries a credential change during connection (repeated: $repeated, rejected: $rejectSetup, lost sessions: $lostSessions, replacement: $replaceDuringRead)",
    async ({ repeated, rejectSetup, lostSessions, replaceDuringRead }) => {
      const state = {
        failNext: false,
        initializations: 0,
        sessionNotFound: lostSessions,
        headers: [] as Record<string, string>[],
        calls: [] as string[],
      };
      let changed: (ref: string) => void = () => {};
      let token = "initial";
      const fetch = mcpFetch(state);
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const result = await fetch(input, init);
        if (state.initializations === 1 || repeated) {
          token = "rotated";
          changed("secret-ref");
          if (rejectSetup) return new Response("Old credential rejected", { status: 401 });
        }
        return result;
      });
      const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: "secret-1" } };
      const pointer = vi.fn(async () => ({ secretId: "secret-1" }));
      const updateMany = vi.fn(async () => ({ count: 1 }));
      const connector = new McpConnector(
        {
          mcpServer: { ...NO_SHARED_SERVERS, findFirst: pointer, updateMany },
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: async () => [assignment], findFirst: async () => assignment },
          secret: { findFirst: async () => ({ id: "secret-1", ciphertext: "secret-ref" }) },
        } as never,
        {
          load: async () => JSON.stringify({ headers: { Authorization: `Bearer ${token}` } }),
          onChange: (listener: typeof changed) => {
            changed = listener;
            return () => {};
          },
        } as never,
        { network: TEST_NETWORK },
      );
      const context = {
        operationId: "test",
        traceId: "test",
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      };
      const close = vi.spyOn(McpSession.prototype, "close");
      const error = vi.spyOn(getLogger(), "error");
      try {
        if (replaceDuringRead) {
          // While the first discovery checks its retry, another caller replaces that session.
          pointer
            .mockResolvedValueOnce({ secretId: "secret-1" })
            .mockImplementationOnce(async () => {
              changed("secret-ref");
              await connector.discoverTools(context);
              return { secretId: "secret-1" };
            });
          const list = vi.spyOn(McpSession.prototype, "listTools");
          try {
            expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
            expect(list).toHaveBeenCalledTimes(1);
            await flush();
            expect(updateMany).toHaveBeenCalledTimes(1);
            expect(updateMany).toHaveBeenCalledWith(
              expect.objectContaining({ data: expect.objectContaining({ healthStatus: "ok" }) }),
            );
            expect(await connector.discoverTools(context)).toMatchObject([
              { name: "mcp__demo__echo" },
            ]);
            expect(state.initializations).toBe(3);
          } finally {
            list.mockRestore();
          }
          return;
        }
        const tools = await connector.discoverTools(context);
        expect(error).not.toHaveBeenCalledWith(
          "mcp.discovery.failed",
          expect.anything(),
          expect.anything(),
        );
        expect(state.initializations).toBe(lostSessions > 0 ? 3 : 2);
        expect(state.calls).toEqual([]);
        if (repeated || lostSessions > 1) {
          expect(tools).toEqual(unavailableOnly());
          await flush();
          expect(updateMany).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ healthStatus: "error" }) }),
          );
          expect(close).toHaveBeenCalledTimes(state.initializations);
        } else {
          expect(close).toHaveBeenCalledTimes(state.initializations - 1);
          expect(tools).toMatchObject([{ name: "mcp__demo__echo" }]);
          expect(state.headers.at(-1)?.authorization).toBe("Bearer rotated");
        }
      } finally {
        await connector.close();
        close.mockRestore();
        error.mockRestore();
      }
    },
  );

  it.each([false, true])(
    "does not self-invalidate when an in-flight OAuth refresh emits onChange before onPersisted (externalChangeAfterRefresh: %s)",
    async (externalChangeAfterRefresh) => {
      const state = {
        failNext: false,
        initializations: 0,
        headers: [] as Record<string, string>[],
        calls: [] as string[],
      };
      let changed: (ref: string) => void = () => {};
      let currentSecretId = "secret-old";
      const materials: Record<string, OAuthMaterial> = {
        "ref-old": {
          oauth: {
            tokens: {
              access_token: "expired-token",
              refresh_token: "refresh-1",
              token_type: "Bearer",
              expires_in: 60,
            },
            obtainedAt: Date.now() - 120_000,
          },
        },
        "ref-new": {
          oauth: {
            tokens: {
              access_token: "fresh-token",
              refresh_token: "refresh-2",
              token_type: "Bearer",
              expires_in: 3600,
            },
            obtainedAt: Date.now(),
          },
        },
        "ref-final": {
          oauth: {
            tokens: {
              access_token: "final-token",
              refresh_token: "refresh-3",
              token_type: "Bearer",
              expires_in: 3600,
            },
            obtainedAt: Date.now(),
          },
        },
      };
      const secretRows: Record<string, { id: string; ciphertext: string }> = {
        "secret-old": { id: "secret-old", ciphertext: "ref-old" },
        "secret-new": { id: "secret-new", ciphertext: "ref-new" },
        "secret-final": { id: "secret-final", ciphertext: "ref-final" },
      };
      const fetch = mcpFetch(state);
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const result = await fetch(input, init);
        if (externalChangeAfterRefresh && state.initializations === 1) {
          currentSecretId = "secret-final";
          changed("ref-new");
        }
        return result;
      });
      const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: "secret-old" } };
      const load = vi.fn(async (ref: string) => JSON.stringify(materials[ref]));
      const oauth = {
        providerFor: vi.fn(
          async (
            _server: unknown,
            _context: unknown,
            loaded: { material: OAuthMaterial },
            onPersisted?: (record?: { id: string; ref: string; material: OAuthMaterial }) => void,
          ) =>
            new StoredMcpOAuthProvider("server-1", loaded.material, async () => undefined, {
              refresh: async () => {
                // Simulate onChange firing for the replaced ref before onPersisted adopts the new one.
                currentSecretId = "secret-new";
                changed("ref-old");
                onPersisted?.({
                  id: "secret-new",
                  ref: "ref-new",
                  material: materials["ref-new"]!,
                });
                return {
                  tokens: materials["ref-new"]!.oauth!.tokens,
                  obtainedAt: materials["ref-new"]!.oauth!.obtainedAt,
                };
              },
            }),
        ),
      };
      const connector = new McpConnector(
        {
          spacePolicy: { findUnique: async () => null },
          mcpServer: {
            ...NO_SHARED_SERVERS,
            findFirst: async () => ({ secretId: currentSecretId }),
          },
          botMcpServer: { findMany: async () => [assignment], findFirst: async () => assignment },
          secret: {
            findFirst: async ({ where }: { where: { id: string } }) => secretRows[where.id] ?? null,
          },
        } as never,
        {
          load,
          onChange: (listener: typeof changed) => {
            changed = listener;
            return () => {};
          },
        } as never,
        { network: TEST_NETWORK },
        oauth as unknown as McpOAuthBroker,
      );
      const context = {
        operationId: "test",
        traceId: "test",
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      };
      const close = vi.spyOn(McpSession.prototype, "close");
      try {
        const tools = await connector.discoverTools(context);
        expect(tools).toMatchObject([{ name: "mcp__demo__echo" }]);
        if (externalChangeAfterRefresh) {
          expect(state.initializations).toBe(2);
          expect(close).toHaveBeenCalledTimes(1);
          expect(state.headers.at(-1)?.authorization).toBe("Bearer final-token");
        } else {
          expect(state.initializations).toBe(1);
          expect(close).not.toHaveBeenCalled();
          expect(state.headers.at(-1)?.authorization).toBe("Bearer fresh-token");

          // A later refresh finishes while a new discovery is reading the previous credential.
          assignment.server.secretId = currentSecretId;
          const persisted = oauth.providerFor.mock.calls[0]![3]!;
          load.mockImplementationOnce(async (ref) => {
            currentSecretId = "secret-final";
            persisted({ id: currentSecretId, ref: "ref-final", material: materials["ref-final"]! });
            return JSON.stringify(materials[ref]);
          });
          await expect(connector.discoverTools(context)).resolves.toMatchObject([
            { name: "mcp__demo__echo" },
          ]);
          expect(load.mock.calls.at(-1)?.[0]).toBe("ref-final");
          expect(state.initializations).toBe(1);
        }
      } finally {
        await connector.close();
        close.mockRestore();
      }
    },
  );

  it("keeps sessions across unchanged TTL reads and reconnects on observed rotation", async () => {
    vi.useFakeTimers();
    const fake = infisicalFake();
    const store = new InfisicalSecretStore({ ...fake.options, cacheTtlMs: 100 });
    const context = {
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    await store.start();
    const record = await store.put(
      JSON.stringify({ headers: { Authorization: "Bearer initial" } }),
      context,
    );
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: record.id } };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      secret: { findFirst: vi.fn(async () => ({ id: record.id, ciphertext: record.ref })) },
    };
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(prisma as never, store, { network: TEST_NETWORK });
    try {
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      const reads = fake.fetcher.mock.calls.length;
      await connector.discoverTools(context);
      expect(fake.fetcher).toHaveBeenCalledTimes(reads);
      expect(state.initializations).toBe(1);
      const changed = vi.fn();
      store.onChange(changed);
      await vi.advanceTimersByTimeAsync(100);
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      expect(changed).not.toHaveBeenCalled();
      // A successful secret read must not let a cancelled caller use the cached tool list.
      const cancelled = new AbortController();
      const originalLoad = store.load.bind(store);
      vi.spyOn(store, "load").mockImplementationOnce(async (...args) => {
        const value = await originalLoad(...args);
        cancelled.abort();
        return value;
      });
      expect(await connector.discoverTools({ ...context, signal: cancelled.signal })).toEqual(
        unavailableOnly(),
      );
      expect(await connector.discoverTools(context)).toMatchObject([{ name: "mcp__demo__echo" }]);
      expect(state.initializations).toBe(1);
      // A slower check of the old session must not evict the replacement.
      const entered = deferred();
      const late = deferred<string>();
      vi.spyOn(store, "load").mockImplementationOnce(() => {
        entered.resolve();
        return late.promise;
      });
      const stale = connector.discoverTools(context);
      await entered.promise;
      fake.values.set(
        record.ref.split(":").at(-1)!,
        JSON.stringify({ headers: { Authorization: "Bearer rotated" } }),
      );
      await vi.advanceTimersByTimeAsync(100);
      await connector.discoverTools(context);
      late.resolve(JSON.stringify({ headers: { Authorization: "Bearer rotated" } }));
      await stale;
      expect(changed).toHaveBeenCalledExactlyOnceWith(record.ref);
      expect(state.initializations).toBe(2);
      expect(state.headers.some((headers) => headers.authorization === "Bearer rotated")).toBe(
        true,
      );
    } finally {
      await connector.close();
      await store.close();
      vi.useRealTimers();
    }
  });

  it("detects rotation after digest eviction and evicts deleted credentials", async () => {
    vi.useFakeTimers();
    const fake = infisicalFake();
    const store = new InfisicalSecretStore({
      ...fake.options,
      cacheTtlMs: 100,
      cacheMaxEntries: 1,
    });
    const context = {
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    await store.start();
    const record = await store.put(
      JSON.stringify({ headers: { Authorization: "Bearer initial" } }),
      context,
    );
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: record.id } };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      secret: { findFirst: vi.fn(async () => ({ id: record.id, ciphertext: record.ref })) },
    };
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(prisma as never, store, { network: TEST_NETWORK });
    try {
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      const changed = vi.fn();
      store.onChange(changed);
      await store.put("unrelated", context);
      fake.values.set(
        record.ref.split(":").at(-1)!,
        JSON.stringify({ headers: { Authorization: "Bearer rotated" } }),
      );
      await vi.advanceTimersByTimeAsync(100);
      await connector.discoverTools(context);
      expect(changed).not.toHaveBeenCalledWith(record.ref);
      expect(state.initializations).toBe(2);
      expect(state.headers.some((headers) => headers.authorization === "Bearer rotated")).toBe(
        true,
      );
      const close = vi.spyOn(McpSession.prototype, "close");
      fake.values.delete(record.ref.split(":").at(-1)!);
      await vi.advanceTimersByTimeAsync(100);
      // Discovery suppresses per-server errors; no tools from the deleted credential survive.
      await expect(connector.discoverTools(context)).resolves.toEqual(unavailableOnly());
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await connector.close();
      await store.close();
      vi.useRealTimers();
    }
  });

  it("reconnects when another process stored a new credential record", async () => {
    const store = new EncryptedSecretStore("test-encryption-key-of-sufficient-length");
    const context = {
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    const first = await store.put(
      JSON.stringify({ headers: { Authorization: "Bearer initial" } }),
      context,
    );
    let current = { id: first.id, ciphertext: first.ciphertext };
    const assignment = () => ({ ...ASSIGNMENT, server: { ...SERVER, secretId: current.id } });
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [assignment()]),
        findFirst: vi.fn(async () => assignment()),
      },
      secret: { findFirst: vi.fn(async () => current) },
    };
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(prisma as never, store, { network: TEST_NETWORK });
    try {
      await connector.discoverTools(context);
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);

      // A credential write from the worker leaves the old record readable here
      // and does not bump the server revision.
      const next = await store.put(
        JSON.stringify({ headers: { Authorization: "Bearer from-worker" } }),
        context,
      );
      current = { id: next.id, ciphertext: next.ciphertext };
      await connector.discoverTools(context);

      expect(state.initializations).toBe(2);
      expect(state.headers.at(-1)?.authorization).toBe("Bearer from-worker");
    } finally {
      await connector.close();
    }
  });

  it("blocks expired credentials during a secret-store outage and recovers after rotation", async () => {
    vi.useFakeTimers();
    const sink = createTestSink();
    const previousLogger = getLogger();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const fake = infisicalFake();
    const store = new InfisicalSecretStore({ ...fake.options, cacheTtlMs: 100 });
    const context = {
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    await store.start();
    const record = await store.put(
      JSON.stringify({ headers: { Authorization: "Bearer initial" } }),
      context,
    );
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: record.id } };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      secret: { findFirst: vi.fn(async () => ({ id: record.id, ciphertext: record.ref })) },
    };
    // Health writes succeed, so they don't add unrelated failure logs.
    Object.assign(prisma, {
      mcpServer: { ...NO_SHARED_SERVERS, updateMany: vi.fn(async () => ({ count: 1 })) },
    });
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(prisma as never, store, { network: TEST_NETWORK });
    try {
      const tools = await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      const reads = fake.fetcher.mock.calls.length;
      fake.offline = true;
      await vi.advanceTimersByTimeAsync(100);
      const events = [];
      for (const tool of tools) {
        const call = { tool: tool.name, args: {}, executionId: "test", route: tool.route };
        for await (const event of connector.execute(call, context)) events.push(event);
      }
      expect(events).toMatchObject([{ type: "error" }]);
      expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
      expect(fake.fetcher.mock.calls.length).toBeGreaterThan(reads);
      expect(state.initializations).toBe(1);
      const log = JSON.stringify([sink.events, events]);
      expect(log).not.toContain("private response value");
      expect(log).not.toContain(record.ref);
      expect(log).not.toContain(record.id);
      expect(log).not.toContain("Bearer initial");
      // Recovery still revalidates and observes a rotation without a manual read.
      fake.offline = false;
      await vi.advanceTimersByTimeAsync(31_000);
      fake.values.set(
        record.ref.split(":").at(-1)!,
        JSON.stringify({ headers: { Authorization: "Bearer rotated" } }),
      );
      expect(await connector.discoverTools(context)).toHaveLength(1);
      expect(state.initializations).toBe(2);
      expect(state.headers.at(-1)?.authorization).toBe("Bearer rotated");
    } finally {
      await connector.close();
      await store.close();
      installLogger(previousLogger);
      vi.useRealTimers();
    }
  });

  it("reconnects a legacy session when migration publishes the old ref through realtime", async () => {
    const fake = infisicalFake();
    const fanout = new InMemoryRealtimeFanout();
    const source = new ComposedSecretStore(new EncryptedSecretStore("fake-key"), undefined, fanout);
    const target = new ComposedSecretStore(
      new EncryptedSecretStore("fake-key"),
      new InfisicalSecretStore(fake.options),
      fanout,
    );
    const worker = new ComposedSecretStore(
      new EncryptedSecretStore("fake-key"),
      new InfisicalSecretStore(fake.options),
      fanout,
    );
    await source.start();
    await target.start();
    await worker.start();
    const context = {
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    const record = await source.put(
      JSON.stringify({ headers: { Authorization: "Bearer fake" } }),
      context,
    );
    const row = { id: record.id, ciphertext: record.ref };
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: record.id } };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      secret: { findFirst: vi.fn(async () => row) },
    };
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const connector = new McpConnector(prisma as never, worker, { network: TEST_NETWORK });
    try {
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      const result = await migrateSecrets(
        {
          async *rows() {
            yield { id: row.id, recordId: row.id, ref: row.ciphertext, label: "secret" };
          },
          async replace(original, ref) {
            if (original.ref !== row.ciphertext) return false;
            row.ciphertext = ref;
            return true;
          },
          async referenced(ref) {
            return row.ciphertext === ref;
          },
        },
        source,
        target,
        context,
        { direction: "forward" },
      );
      expect(result.migrated).toBe(1);
      await connector.discoverTools(context);
      expect(state.initializations).toBe(2);
    } finally {
      await connector.close();
      await source.close();
      await target.close();
      await worker.close();
      await fanout.close();
    }
  });

  it("keeps large MCP schemas out of the initial runtime tool catalog", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      tools: Array.from({ length: 30 }, (_, index) => ({
        name: `tool_${String(index).padStart(2, "0")}`,
        description: `Tool ${index}`,
        inputSchema: {
          type: "object",
          properties: { value: { type: "string", description: `schema-marker-${index}` } },
          required: ["value"],
        },
      })),
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;

    const tools = await connector.discoverTools(context);

    expect(tools).toHaveLength(3);
    expect(tools.map((tool) => tool.name)).toEqual([
      "connectors_search_tools",
      "connectors_load_tool",
      "connectors_execute_tool",
    ]);
    // Anthropic rejects Claude Code OAuth requests carrying any `mcp_`-prefixed tool name.
    expect(tools.every((tool) => !tool.name.startsWith("mcp_"))).toBe(true);
    expect(JSON.stringify(tools)).not.toContain("schema-marker");
    await connector.close();
  });

  it("keeps a same-slug shared server discoverable only for pinned watches", async () => {
    const connector = new McpConnector(
      {
        mcpServer: { findMany: async () => [{ ...SERVER, id: "shared", organizationId: "org" }] },
        spacePolicy: { findUnique: async () => null },
        botMcpServer: { findMany: async () => [ASSIGNMENT] },
      } as never,
      {} as never,
      { network: { ...TEST_NETWORK, fetch: mcpFetch({ failNext: false, initializations: 0 }) } },
    );
    const context = {
      operationId: "watch",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    };
    try {
      const ids = async (pinnedWatch: boolean) =>
        (await connector.discoverTools({ ...context, pinnedWatch })).map(
          (tool) => tool.route?.resourceId,
        );
      expect(await ids(false)).toEqual([SERVER.id]);
      expect(await ids(true)).toEqual([SERVER.id, "shared"]);
    } finally {
      await connector.close();
    }
  });

  it("uses distinct catalog groups for assigned servers with colliding names", async () => {
    const first = { ...SERVER, name: "Notion", slug: "slug-a" };
    const second = { ...first, id: "server-2", slug: "slug-b" };
    const unavailable = {
      ...first,
      id: "server-3",
      name: "notion",
      slug: "slug-c",
      endpoint: "https://mcp.example.test/unavailable",
    };
    const unique = { ...first, id: "server-4", name: "Docs", slug: "slug-d" };
    const healthyFetch = mcpFetch({ failNext: false, initializations: 0 });
    const connector = new McpConnector(
      {
        mcpServer: { findMany: async () => [unavailable, unique] },
        spacePolicy: { findUnique: async () => null },
        botMcpServer: {
          findMany: async () =>
            [first, second].map((server) => ({ ...ASSIGNMENT, serverId: server.id, server })),
        },
      } as never,
      {} as never,
      {
        network: {
          ...TEST_NETWORK,
          fetch: async (input, init) =>
            logicalHref(input, init) === unavailable.endpoint
              ? new Response("unavailable", { status: 500 })
              : healthyFetch(input, init),
        },
      },
    );
    try {
      const tools = await connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never);
      expect(tools.map(({ name, route }) => [name, route?.catalogGroup])).toEqual([
        ["mcp__slug-a__echo", "Notion (slug-a)"],
        ["mcp__slug-b__echo", "Notion (slug-b)"],
        ["mcp__slug-c__unavailable", "notion (slug-c)"],
        ["mcp__slug-d__echo", "Docs"],
      ]);
    } finally {
      await connector.close();
    }
  });

  it("exposes 20 MCP tools directly and switches at 21", async () => {
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    for (const count of [20, 21]) {
      const state = {
        failNext: false,
        initializations: 0,
        tools: Array.from({ length: count }, (_, index) => ({
          name: `tool_${index}`,
          inputSchema: { type: "object" },
        })),
      };
      vi.stubGlobal("fetch", mcpFetch(state));
      const connector = new McpConnector(
        {
          mcpServer: NO_SHARED_SERVERS,
          spacePolicy: { findUnique: async () => null },
          botMcpServer: {
            findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
            findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
          },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      const tools = await connector.discoverTools(context);
      if (count === 20) {
        expect(tools).toHaveLength(20);
        expect(tools[0]?.name).toMatch(/^mcp__demo__/);
      } else {
        expect(tools.map((tool) => tool.name)).toEqual([
          "connectors_search_tools",
          "connectors_load_tool",
          "connectors_execute_tool",
        ]);
      }
      await connector.close();
    }
  });

  it("labels a spilled catalog with the server name when the slug is opaque", async () => {
    const slug = "integration-aaa231a9";
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, slug, name: "Docs" } };
    vi.stubGlobal(
      "fetch",
      mcpFetch({
        failNext: false,
        initializations: 0,
        tools: Array.from({ length: DIRECT_TOOL_LIMIT + 1 }, (_, index) => ({
          name: `tool_${index}`,
          inputSchema: { type: "object" },
        })),
      }),
    );
    const connector = new McpConnector(
      {
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: {
          findMany: vi.fn().mockResolvedValue([assignment]),
          findFirst: vi.fn().mockResolvedValue(assignment),
        },
      } as never,
      {} as never,
      { network: TEST_NETWORK },
    );
    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    const search = tools.find((tool) => tool.name === "connectors_search_tools");
    expect(search?.description).toContain("Docs:");
    expect(search?.description).toContain("sources listed here only");
    expect(search?.description).not.toContain(slug);
    await connector.close();
  });

  it("records a discovery failure as a failed tool completion", async () => {
    vi.stubGlobal("fetch", mcpFetch({ failNext: true, initializations: 0 }));
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
      events: { append },
    });

    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        runId: "run-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual(unavailableOnly());

    expect(append).toHaveBeenCalledTimes(1);
    expect(append.mock.calls[0]?.[0]).toMatchObject({
      spaceId: "w1",
      threadId: "thread-1",
      botId: "bot-1",
      runId: "run-1",
      type: "agent.tool.completed",
      payload: {
        name: "mcp__demo__discovery",
        executionId: "mcp-discovery-demo-run-1-0",
        outcome: "error",
      },
    });
    expect(append.mock.calls[0]?.[0].payload.error).toEqual(expect.any(String));
    await connector.close();
  });

  it("records a failed lookup of the bot's servers before the registry drops it", async () => {
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockRejectedValue(new Error("lookup failed")) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
      events: { append },
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      runId: "run-1",
      signal: new AbortController().signal,
    } as never;

    await expect(connector.discoverTools(context)).rejects.toThrow("lookup failed");
    await expect(new ConnectorRegistry([connector]).discoverTools(context)).resolves.toEqual([]);

    expect(append).toHaveBeenCalledTimes(2);
    expect(append.mock.calls[0]?.[0]).toMatchObject({
      threadId: "thread-1",
      runId: "run-1",
      type: "agent.tool.completed",
      payload: { name: "mcp__discovery", outcome: "error" },
    });
    await connector.close();
  });

  it("still offers the stand-in tool when closing the failed session throws", async () => {
    const state = { failNext: false, initializations: 0, ttlMs: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
      mcpServer: { ...NO_SHARED_SERVERS, updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
      events: { append },
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      runId: "run-1",
      signal: new AbortController().signal,
    } as never;
    await expect(connector.discoverTools(context)).resolves.not.toEqual([]);

    state.failNext = true;
    const close = vi.spyOn(McpSession.prototype, "close").mockRejectedValue(new Error("busy"));
    try {
      await expect(connector.discoverTools(context)).resolves.toEqual(unavailableOnly());
      expect(append.mock.calls.at(-1)?.[0].payload).toMatchObject({
        name: "mcp__demo__discovery",
        outcome: "error",
      });
    } finally {
      close.mockRestore();
    }
    await connector.close();
  });

  it("redacts credentials of a connect that failed before the session was cached", async () => {
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
    };
    // The connect itself fails, so the session never reaches the cache. The upstream
    // body quotes back the header it was sent, the way a strict server rejects one.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("rejected credential local-key", { status: 500 })),
    );
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
    };
    const connector = new McpConnector(
      prisma as never,
      {
        load: vi.fn().mockReturnValue(JSON.stringify({ headers: { "X-Api-Key": "local-key" } })),
      } as never,
      { network: TEST_NETWORK, events: { append }, allowPrivateEndpoint: true },
    );

    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        runId: "run-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual(unavailableOnly());

    expect(append).toHaveBeenCalledTimes(1);
    const reason = String(append.mock.calls[0]?.[0].payload.error);
    expect(reason).not.toContain("local-key");
    expect(reason).toContain("[redacted]");
    await connector.close();
  });

  it("redacts the same failed connect for every concurrent waiter", async () => {
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("rejected credential local-key", { status: 500 })),
    );
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([localAssignment]),
        findFirst: vi.fn().mockResolvedValue(localAssignment),
      },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
    };
    const connector = new McpConnector(
      prisma as never,
      {
        load: vi.fn().mockReturnValue(JSON.stringify({ headers: { "X-Api-Key": "local-key" } })),
      } as never,
      { network: TEST_NETWORK, events: { append }, allowPrivateEndpoint: true },
    );
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      runId: "run-1",
      signal: new AbortController().signal,
    };

    // Both callers land on the same pending connect, so both receive the one
    // rejection it produces. Neither may see the credential it reflected.
    const [first, second] = await Promise.all([
      connector.discoverTools(context as never),
      connector.discoverTools(context as never),
    ]);

    expect(first).toEqual(unavailableOnly());
    expect(second).toEqual(unavailableOnly());
    // The reason the model reads is redacted the same way.
    expect(JSON.stringify([first, second])).not.toContain("local-key");
    expect(first[0]?.description).toContain("[redacted]");
    expect(append).toHaveBeenCalledTimes(2);
    for (const call of append.mock.calls) {
      const message = String(call[0].payload.error);
      expect(message).not.toContain("local-key");
      expect(message).toContain("[redacted]");
    }
    await connector.close();
  });

  it("gives every discovery failure of one run its own executionId", async () => {
    vi.stubGlobal("fetch", mcpFetch({ failNext: true, initializations: 0 }));
    const append = vi.fn().mockResolvedValue(undefined);
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
      run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
      events: { append },
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      runId: "run-1",
      signal: new AbortController().signal,
    };

    // Discovery is reached again on every lazy catalog access inside the same run; past
    // the failure backoff, the server is tried (and can fail) again.
    await connector.discoverTools(context as never);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
    await connector.discoverTools(context as never);
    vi.mocked(Date.now).mockRestore();

    expect(append).toHaveBeenCalledTimes(2);
    const ids = append.mock.calls.map((call) => call[0].payload.executionId);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^mcp-discovery-demo-run-1-\d+$/);
    await connector.close();
  });

  describe("a server the user has to fix", () => {
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const connectorWith = (server: typeof SERVER, network = TEST_NETWORK) =>
      new McpConnector(
        {
          spacePolicy: { findUnique: async () => null },
          botMcpServer: {
            findMany: vi.fn(async () => [{ ...ASSIGNMENT, server }]),
          },
          mcpServer: { ...NO_SHARED_SERVERS, updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
        } as never,
        {} as never,
        { network },
      );

    it("connects an endpoint saved as SSE that now answers Streamable HTTP", async () => {
      const state = { failNext: false, initializations: 0 };
      vi.stubGlobal("fetch", mcpFetch(state));
      const connector = connectorWith({ ...SERVER, transport: "sse" });
      const error = vi.spyOn(getLogger(), "error");
      try {
        const tools = await connector.discoverTools(context);
        expect(tools).not.toEqual(unavailableOnly());
        expect(state.initializations).toBe(1);
        expect(error).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("warns when an SSE endpoint is not an MCP server", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("not found", { status: 404 })),
      );
      const connector = connectorWith({ ...SERVER, transport: "sse" });
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("mcp discovery failed for server demo", {
          reason: expect.stringContaining("404"),
        });
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("warns instead of reporting an error, and waits longer for a reconnect", async () => {
      const requests = vi.fn(async () => new Response("unauthorized", { status: 401 }));
      vi.stubGlobal("fetch", requests);
      const server = { ...SERVER };
      const connector = connectorWith(server);
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          "mcp discovery failed for server demo",
          expect.objectContaining({ reason: expect.any(String) }),
        );
        const tried = requests.mock.calls.length;

        // Well past the usual backoff cap, nothing is sent yet.
        const now = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(now + 30 * 60_000);
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(requests).toHaveBeenCalledTimes(tried);

        // Reconnecting bumps the revision, which ends the wait.
        server.revision = 2;
        await connector.discoverTools(context);
        const retried = requests.mock.calls.length;
        expect(retried).toBeGreaterThan(tried);

        // A refresh that failed only briefly still gets another try after an hour.
        clock.mockReturnValue(now + 2 * 60 * 60_000);
        await connector.discoverTools(context);
        expect(requests.mock.calls.length).toBeGreaterThan(retried);
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it.each([
      [
        "a failure",
        "ok",
        (): Promise<Response> => Promise.resolve(new Response("unauthorized", { status: 401 })),
      ],
      ["a success", "error", null],
    ] as const)(
      "keeps %s from a discovery begun before sign-in off the new revision",
      async (_case, fresh, answer) => {
        const waiting = deferred();
        const started = deferred();
        const server = mcpFetch({ failNext: false, initializations: 0 }, SERVER.endpoint);
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            started.resolve();
            await waiting.promise;
            return answer ? answer() : server(input, init);
          }),
        );
        const row = { revision: 1, healthStatus: "unknown" };
        const writes = vi.fn(
          async ({
            where,
            data,
          }: {
            where: { AND: [{ revision?: number }] };
            data: { healthStatus: string };
          }) => {
            if (where.AND[0].revision !== undefined && where.AND[0].revision !== row.revision)
              return { count: 0 };
            row.healthStatus = data.healthStatus;
            return { count: 1 };
          },
        );
        const connector = new McpConnector(
          {
            spacePolicy: { findUnique: async () => null },
            botMcpServer: { findMany: vi.fn(async () => [ASSIGNMENT]) },
            mcpServer: { ...NO_SHARED_SERVERS, updateMany: writes },
          } as never,
          {} as never,
          { network: TEST_NETWORK },
        );
        try {
          const discovering = connector.discoverTools(context);
          await started.promise;
          // Sign-in bumps the revision and the new revision's check records its own result.
          row.revision = 2;
          row.healthStatus = fresh;
          waiting.resolve();
          await discovering;
          await vi.waitFor(() => expect(writes).toHaveBeenCalled());
          expect(row.healthStatus).toBe(fresh);
        } finally {
          waiting.resolve();
          vi.restoreAllMocks();
          await connector.close();
        }
      },
    );

    it.each(["before", "during"])(
      "clears the saved install if its rewrite fails %s cleanup",
      async (when) => {
        const saved = { ...SERVER, revision: 1, healthCheckedAt: new Date(100) };
        let status = "installing";
        const release = deferred();
        const updateMany = vi
          .fn()
          .mockImplementationOnce(async () => {
            await release.promise;
            throw new Error("write failed");
          })
          .mockImplementation(({ where, data }) => {
            if (where.healthStatus !== status || Number(where.healthCheckedAt) !== 100)
              return { count: 0 };
            status = data.healthStatus;
            return { count: 1 };
          });
        const sessions = new McpSessions({ mcpServer: { updateMany } } as never, {} as never);
        const writing = sessions.recordHealth(
          saved.id,
          { status: "installing", observedAt: new Date(200) },
          { revision: 1 },
        );
        if (when === "before") {
          release.resolve();
          await writing;
        }
        const cleanup = sessions.clearInstallation(saved as never);
        release.resolve();
        await Promise.all([writing, cleanup]);
        await sessions.close();
        expect(status).toBe("unknown");
      },
    );

    it("publishes the last overlapping success after another worker reports a failure", async () => {
      const release = deferred();
      const row = { healthStatus: "unknown", healthCheckedAt: new Date(0) };
      const updateMany = vi.fn(async ({ data }: { data: typeof row }) => {
        if (data.healthCheckedAt < row.healthCheckedAt) return { count: 0 };
        Object.assign(row, data);
        await release.promise;
        return { count: 1 };
      });
      const sessions = new McpSessions({ mcpServer: { updateMany } } as never, {} as never);
      const report = (at: number) =>
        sessions.recordHealth(
          SERVER.id,
          { status: "ok", toolCount: 2, observedAt: new Date(at) },
          { revision: 1 },
        );
      const first = report(100);
      // A worker updates the row after the first commit but before its acknowledgement.
      Object.assign(row, { healthStatus: "error", healthCheckedAt: new Date(150) });
      const second = report(200);
      const third = report(300);
      release.resolve();
      await Promise.all([first, second, third]);
      await report(400);
      expect(row).toMatchObject({ healthStatus: "ok", healthCheckedAt: new Date(300) });
      expect(updateMany).toHaveBeenCalledTimes(2);
      await sessions.close();
    });

    it("retries an identical fresh result if a newer manual check rejected the first write", async () => {
      const release = deferred();
      const updateMany = vi
        .fn()
        .mockResolvedValue({ count: 1 })
        .mockImplementationOnce(async () => {
          await release.promise;
          return { count: 0 };
        });
      const sessions = new McpSessions({ mcpServer: { updateMany } } as never, {} as never);
      const report = (at: number) =>
        sessions.recordHealth(
          SERVER.id,
          { status: "ok", toolCount: 2, observedAt: new Date(at) },
          { revision: 1 },
        );
      const first = report(100);
      const next = report(200);
      release.resolve();
      await Promise.all([first, next]);
      await report(300);
      expect(updateMany.mock.calls.map(([query]) => query.data.healthCheckedAt.getTime())).toEqual([
        100, 200,
      ]);
      await sessions.close();
    });

    it("writes an identical observation again once the revision changes", async () => {
      vi.stubGlobal("fetch", mcpFetch({ failNext: false, initializations: 0 }, SERVER.endpoint));
      const server = { ...SERVER };
      const writes = vi.fn().mockResolvedValue({ count: 1 });
      const connector = new McpConnector(
        {
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: vi.fn(async () => [{ ...ASSIGNMENT, server }]) },
          mcpServer: { ...NO_SHARED_SERVERS, updateMany: writes },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      const revisions = () => writes.mock.calls.map(([call]) => call.where.AND[0].revision);
      try {
        await connector.discoverTools(context);
        await connector.discoverTools(context);
        // The same result for the same revision within a minute is not rewritten.
        await vi.waitFor(() => expect(revisions()).toEqual([1]));
        // Signing in bumps the revision; its first, identical result must still be recorded.
        server.revision = 2;
        await connector.discoverTools(context);
        await vi.waitFor(() => expect(revisions()).toEqual([1, 2]));
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("records a check only for the revision it probed", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("unauthorized", { status: 401 })),
      );
      const writes = vi.fn().mockResolvedValue({ count: 0 });
      const connector = new McpConnector(
        {
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: vi.fn(async () => []) },
          mcpServer: { ...NO_SHARED_SERVERS, updateMany: writes },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      try {
        // Signing in bumps the revision, so a check of revision 1 must not land on revision 2.
        const result = await connector.probe({ ...SERVER, revision: 1 } as never, {
          spaceId: "w1",
          userId: "u1",
        });
        expect(writes).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              AND: [
                { id: SERVER.id, revision: 1 },
                {
                  OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lte: result.observedAt } }],
                },
              ],
            },
          }),
        );
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("returns the probe result without writing health when recordHealth is false", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("unauthorized", { status: 401 })),
      );
      const writes = vi.fn().mockResolvedValue({ count: 1 });
      const connector = new McpConnector(
        {
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: vi.fn(async () => []) },
          mcpServer: { ...NO_SHARED_SERVERS, updateMany: writes },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      try {
        const result = await connector.probe({ ...SERVER, revision: 1 } as never, {
          spaceId: "w1",
          userId: "u1",
          recordHealth: false,
        });
        expect(result.status).toBe("error");
        expect(writes).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("clears the cached health observation on recordHealth: false so discovery writes again", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("unauthorized", { status: 401 })),
      );
      const writes = vi.fn().mockResolvedValue({ count: 1 });
      const connector = new McpConnector(
        {
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: vi.fn(async () => [ASSIGNMENT]) },
          mcpServer: { ...NO_SHARED_SERVERS, updateMany: writes },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      try {
        // First discovery populates the per-server health-write dedupe cache.
        await connector.discoverTools(context);
        expect(writes).toHaveBeenCalledTimes(1);
        // A manual probe whose caller writes health itself invalidates that cache.
        await connector.probe({ ...SERVER, revision: 1 } as never, {
          spaceId: "w1",
          userId: "u1",
          recordHealth: false,
        });
        expect(writes).toHaveBeenCalledTimes(1);
        // Clear discovery backoff so the next discovery observes the same state immediately.
        (
          connector as unknown as { discoveryBackoff: Map<string, unknown> }
        ).discoveryBackoff.clear();
        await connector.discoverTools(context);
        expect(writes).toHaveBeenCalledTimes(2);
      } finally {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("lets a recorded install clear its status after another user's unrecorded check", async () => {
      const installing = deferred();
      const settle = deferred();
      vi.spyOn(installer, "ensureMcpPackage")
        .mockRejectedValue(new Error("install aborted"))
        .mockImplementationOnce(async (_spec, options) => {
          options?.onInstall?.();
          installing.resolve();
          await settle.promise;
          await options?.onSettled?.();
          throw new Error("install aborted");
        });
      const writes = vi.fn().mockResolvedValue({ count: 1 });
      const connector = new McpConnector(
        { mcpServer: { ...NO_SHARED_SERVERS, updateMany: writes } } as never,
        {} as never,
        { network: TEST_NETWORK, stdioEnabled: true, allowedCommands: ["npx"] },
      );
      const server = {
        ...SERVER,
        transport: "stdio",
        endpoint: null,
        command: "npx",
        args: ["-y", "@demo/mcp@1.0.0"],
        revision: 1,
      };
      const recording = connector.probe(server as never, { spaceId: "w1", userId: "u1" });
      try {
        await installing.promise;
        await connector.probe(server as never, {
          spaceId: "w1",
          userId: "u2",
          recordHealth: false,
        });
        settle.resolve();
        await recording;
        expect(writes.mock.calls.map(([query]) => query.data.healthStatus)).toEqual([
          "installing",
          "unknown",
          "error",
        ]);
      } finally {
        settle.resolve();
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("clears an interrupted save's installing marker before shutdown finishes", async () => {
      const install = vi
        .spyOn(installer, "ensureMcpPackage")
        .mockRejectedValue(new Error("unexpected install"));
      const entered = deferred();
      const release = deferred();
      const writing = deferred();
      const finishWrite = deferred();
      const updateMany = vi.fn(async () => {
        writing.resolve();
        await finishWrite.promise;
        return { count: 1 };
      });
      const connector = new McpConnector(
        {
          mcpServer: { updateMany },
          secret: { findFirst: async () => ({ id: "credential", ciphertext: "ref" }) },
        } as never,
        {
          load: async () => {
            entered.resolve();
            await release.promise;
            return "{}";
          },
        } as never,
        { stdioEnabled: true, allowedCommands: ["npx"] },
      );
      const server = {
        ...SERVER,
        transport: "stdio",
        command: "npx",
        args: ["-y", "@demo/mcp@1.0.0"],
        endpoint: null,
        secretId: "credential",
      };
      const pending = connector.probe(server as never, { spaceId: "w1", userId: "u1" });
      await entered.promise;
      const closed = vi.fn();
      const closing = connector.close().then(closed);
      release.resolve();
      await writing.promise;
      await flush();
      expect(closed).not.toHaveBeenCalled();
      finishWrite.resolve();
      await closing;
      expect(install).not.toHaveBeenCalled();
      install.mockRestore();
      expect(await pending).toEqual({ status: "unknown" });
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          id: server.id,
          revision: server.revision,
          healthStatus: "installing",
          healthCheckedAt: null,
        },
        data: expect.objectContaining({ healthStatus: "unknown" }),
      });
    });

    it("leaves another worker's recovery intact when a detached install settles", async () => {
      const entered = deferred();
      let settle: (() => unknown) | undefined;
      vi.spyOn(installer, "ensureMcpPackage").mockImplementationOnce(async (_spec, options) => {
        options?.onInstall?.();
        settle = options?.onSettled;
        entered.resolve();
        await new Promise<void>((resolve) =>
          options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw new Error("interrupted");
      });
      let status = "unknown";
      const updateMany = async ({
        where,
        data,
      }: {
        where: { healthStatus?: string };
        data: { healthStatus: string };
      }) => {
        if (!where.healthStatus || where.healthStatus === status) status = data.healthStatus;
      };
      const connector = new McpConnector(
        { mcpServer: { ...NO_SHARED_SERVERS, updateMany } } as never,
        {} as never,
        { network: TEST_NETWORK, stdioEnabled: true, allowedCommands: ["npx"] },
      );
      try {
        const server = {
          ...SERVER,
          transport: "stdio",
          endpoint: null,
          command: "npx",
          args: ["-y", "@demo/mcp@1.0.0"],
          revision: 1,
        };
        const pending = connector.probe(server as never, { spaceId: "w1", userId: "u1" });
        await entered.promise;
        const closing = connector.close();
        await Promise.all([pending, closing]);
        expect(status).toBe("unknown");
        status = "ok";
        await settle?.();
        expect(status).toBe("ok");
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("suppresses stdio installer health writes too when recordHealth is false", async () => {
      let callbacksRan = 0;
      vi.spyOn(installer, "ensureMcpPackage").mockImplementation(async (_spec, options) => {
        options?.onInstall?.();
        await options?.onSettled?.();
        callbacksRan += 1;
        throw new Error("install aborted");
      });
      const writes = vi.fn().mockResolvedValue({ count: 1 });
      const connector = new McpConnector(
        {
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: vi.fn(async () => []) },
          mcpServer: { ...NO_SHARED_SERVERS, updateMany: writes },
        } as never,
        {} as never,
        {
          network: TEST_NETWORK,
          stdioEnabled: true,
          allowedCommands: ["npx"],
        },
      );
      const stdioServer = {
        ...SERVER,
        transport: "stdio",
        endpoint: null,
        command: "npx",
        args: ["-y", "@demo/mcp@1.0.0"],
        revision: 1,
      };
      try {
        const result = await connector.probe(stdioServer as never, {
          spaceId: "w1",
          userId: "u1",
          recordHealth: false,
        });
        expect(callbacksRan).toBe(1);
        expect(result.status).toBe("error");
        expect(writes).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("warns when the server changed after the run read it", async () => {
      const server = { ...SERVER, secretId: "old" };
      const connector = new McpConnector(
        {
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: vi.fn(async () => [{ ...ASSIGNMENT, server }]) },
          // A reconnect replaced the secret and bumped the revision this run still holds.
          mcpServer: {
            ...NO_SHARED_SERVERS,
            findFirst: vi.fn(async () => null),
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          },
          secret: { findFirst: vi.fn(async () => null) },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
      );
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("mcp discovery failed for server demo", {
          reason: "MCP server changed while connecting",
        });
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("warns when the host no longer resolves, and waits for a new address", async () => {
      vi.stubGlobal("fetch", mcpFetch({ failNext: false, initializations: 0 }));
      const resolveHostname = vi.fn(async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND mcp.example.test"), {
          code: "ENOTFOUND",
        });
      });
      const server = { ...SERVER };
      const connector = connectorWith(server, { ...TEST_NETWORK, resolveHostname });
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("mcp discovery failed for server demo", {
          reason: expect.stringContaining("ENOTFOUND"),
        });
        const tried = resolveHostname.mock.calls.length;

        // A host name that is gone (an expired tunnel) will not come back on its own.
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 30 * 60_000);
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(resolveHostname).toHaveBeenCalledTimes(tried);

        // Editing the address bumps the revision, which ends the wait.
        server.revision = 2;
        await connector.discoverTools(context);
        expect(resolveHostname.mock.calls.length).toBeGreaterThan(tried);
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("warns when the host times out, and retries it on the usual backoff", async () => {
      const requests = vi.fn(async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect ETIMEDOUT 192.0.2.1:443"), {
            code: "ETIMEDOUT",
          }),
        });
      });
      vi.stubGlobal("fetch", requests);
      const connector = connectorWith(SERVER);
      const info = vi.spyOn(getLogger(), "info");
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("mcp discovery failed for server demo", {
          reason: expect.stringContaining("ETIMEDOUT"),
        });
        const tried = requests.mock.calls.length;

        await connector.discoverTools(context);
        expect(requests.mock.calls).toHaveLength(tried);
        expect(info.mock.calls.filter(([event]) => event === "mcp.discovery_timing")).toMatchObject(
          [
            [
              "mcp.discovery_timing",
              { "mcp.outcome": "error", "mcp.list_attempts": 0, "mcp.cache": "not_checked" },
            ],
            [
              "mcp.discovery_timing",
              { "mcp.outcome": "backoff", "mcp.list_attempts": 0, "mcp.cache": "not_checked" },
            ],
          ],
        );

        // A host that is only down is tried again once the short backoff passes.
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
        await connector.discoverTools(context);
        expect(requests.mock.calls.length).toBeGreaterThan(tried);
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("warns when the server's OAuth endpoint fails, and retries it on the usual backoff", async () => {
      const requests = vi.fn(async () => {
        throw new ServerError("");
      });
      vi.stubGlobal("fetch", requests);
      const connector = connectorWith(SERVER);
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("mcp discovery failed for server demo", {
          reason: expect.any(String),
        });
        const tried = requests.mock.calls.length;

        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
        await connector.discoverTools(context);
        expect(requests.mock.calls.length).toBeGreaterThan(tried);
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it.each([
      ["refuses the client", () => new InvalidClientMetadataError("client not recognized"), false],
      [
        "cannot register a client",
        () => new Error("Incompatible auth server: does not support dynamic client registration"),
        false,
      ],
      ["rate limits the client", () => new TooManyRequestsError("slow down"), true],
    ])("warns when the server's OAuth endpoint %s", async (_, failure, retriesSoon) => {
      const requests = vi.fn(async () => {
        throw failure();
      });
      vi.stubGlobal("fetch", requests);
      const connector = connectorWith(SERVER);
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("mcp discovery failed for server demo", {
          reason: expect.any(String),
        });
        const tried = requests.mock.calls.length;

        // A refusal waits for the user to reconnect; a rate limit is retried on the usual backoff.
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
        await connector.discoverTools(context);
        expect(requests.mock.calls.length > tried).toBe(retriesSoon);
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it.each([
      [
        "a web page",
        () =>
          new Response("<!doctype html><title>Home</title>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      ],
      [
        "a non-MCP API",
        () => Response.json({ error: { code: "model_required" } }, { status: 400 }),
      ],
      ["a redirect", () => new Response(null, { status: 302, headers: { location: "/login" } })],
      [
        "a server error page",
        () =>
          new Response("<html><title>500 Internal Server Error</title></html>", {
            status: 500,
            headers: { "content-type": "text/html" },
          }),
      ],
    ])("warns when the endpoint answers with %s", async (_, answer) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => answer()),
      );
      const connector = connectorWith(SERVER);
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("mcp discovery failed for server demo", {
          reason: expect.any(String),
        });
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it.each([
      [-32000, "warn"],
      [-32602, "error"],
    ])("logs a JSON-RPC error %i from the server at %s", async (code, level) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const { id } = (await request.json()) as { id?: number };
          return Response.json({
            jsonrpc: "2.0",
            id,
            error: { code, message: "Upstream MCP server error" },
          });
        }),
      );
      const connector = connectorWith(SERVER);
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(level === "warn" ? error : warn).not.toHaveBeenCalled();
        expect(level === "warn" ? warn : error).toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("warns when the run was cancelled before it listed a live session's tools", async () => {
      vi.stubGlobal("fetch", mcpFetch({ failNext: false, initializations: 0, ttlMs: 0 }));
      const connector = connectorWith(SERVER);
      const run = new AbortController();
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        await connector.discoverTools(context);
        run.abort();
        expect(
          await connector.discoverTools({ ...(context as object), signal: run.signal } as never),
        ).toEqual(unavailableOnly());
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("mcp discovery failed for server demo", {
          reason: expect.stringContaining("aborted"),
        });
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("warns when the server does not list its tools in time", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_input: string | URL | Request, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              const abort = () =>
                reject(init?.signal?.reason ?? new DOMException("Aborted", "AbortError"));
              if (init?.signal?.aborted) abort();
              else init?.signal?.addEventListener("abort", abort, { once: true });
            }),
        ),
      );
      const controller = new AbortController();
      const connector = new McpConnector(
        {
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: vi.fn(async () => [ASSIGNMENT]) },
          mcpServer: { ...NO_SHARED_SERVERS, updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
        } as never,
        {} as never,
        { network: TEST_NETWORK, discoveryTimeoutMs: 50 },
      );
      const error = vi.spyOn(getLogger(), "error");
      const warn = vi.spyOn(getLogger(), "warn");
      try {
        expect(
          await connector.discoverTools({
            ...(context as object),
            signal: controller.signal,
          } as never),
        ).toEqual(unavailableOnly());
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("mcp discovery failed for server demo", {
          reason: expect.stringContaining("did not list its tools"),
        });
      } finally {
        controller.abort();
        vi.restoreAllMocks();
        await connector.close();
      }
    });

    it("still reports an unexpected failure as an error", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new TypeError("boom");
        }),
      );
      const connector = connectorWith(SERVER);
      const error = vi.spyOn(getLogger(), "error");
      try {
        expect(await connector.discoverTools(context)).toEqual(unavailableOnly());
        expect(error).toHaveBeenCalledWith("mcp.discovery.failed", expect.any(Error), {
          "connector.id": SERVER.id,
        });
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    });
  });

  it("leaves no discovery event when the failure happens outside a run", async () => {
    vi.stubGlobal("fetch", mcpFetch({ failNext: true, initializations: 0 }));
    const append = vi.fn().mockResolvedValue(undefined);
    const connector = new McpConnector(
      {
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
      } as never,
      {} as never,
      { network: TEST_NETWORK, events: { append } },
    );

    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual(unavailableOnly());

    expect(append).not.toHaveBeenCalled();
    await connector.close();
  });

  it("returns no tools when the MCP catalog is empty", async () => {
    const connector = new McpConnector(
      {
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: { findMany: vi.fn().mockResolvedValue([]) },
      } as never,
      {} as never,
    );
    await expect(
      connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);
    await connector.close();
  });

  it.each([DIRECT_TOOL_LIMIT, DIRECT_TOOL_LIMIT + 1])(
    "reads an MCP-only watch with production provider order and %i connected tools",
    async (count) => {
      const state = {
        failNext: false,
        initializations: 0,
        calls: [] as string[],
        tools: Array.from({ length: count }, (_, index) => ({
          name: `tool_${index}`,
          inputSchema: {
            type: "object",
            properties: { value: { type: "string" } },
            required: ["value"],
          },
          annotations: { readOnlyHint: true },
        })),
      };
      vi.stubGlobal("fetch", mcpFetch(state));
      const prisma = {
        capabilityInstall: { findMany: vi.fn().mockResolvedValue([]) },
        integrationProviderConfig: { findUnique: vi.fn().mockResolvedValue(null) },
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: {
          findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
          findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
        },
        space: {
          findFirst: vi.fn().mockResolvedValue(null),
          findUniqueOrThrow: async () => ({
            organization: { allowPersonalMcp: true, allowCustomApis: true },
          }),
        },
        connection: { findMany: vi.fn().mockResolvedValue([]) },
        spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
        actionApprovalRule: { findMany: vi.fn().mockResolvedValue([]) },
        userActionApprovalRule: { findMany: vi.fn().mockResolvedValue([]) },
      };
      const mcp = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
      const secrets = new EncryptedSecretStore("test-encryption-key");
      const integrationSettings = new IntegrationProviderSettings(
        prisma as never,
        secrets,
        "test-identity",
      );
      const connector = new ConnectorRegistry([
        new InstalledConnectorProvider(prisma as never, secrets),
        ...integrationSettings.providers(),
        mcp,
      ]);
      const execute = vi.spyOn(mcp, "execute");
      const routine = {
        id: "routine-1",
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        watch: {
          kind: "tool" as const,
          tool: `mcp__demo__tool_${count - 1}`,
          args: { value: "ok" },
          everyMinutes: 5,
          loud: false,
        },
        watchState: null,
      };
      try {
        const deps = { prisma, connector } as never;
        const baseline = await checkRoutineWatch(deps, routine);
        expect(baseline).toMatchObject({ changed: false, state: { outcome: "baseline" } });
        await validateRoutineWatch(deps, routine.watch, routine);
        expect(state.calls).toEqual([`tool_${count - 1}`]);
        const unchanged = await checkRoutineWatch(deps, {
          ...routine,
          watchState: baseline.state,
        });
        expect(unchanged).toMatchObject({ changed: false, state: { outcome: "unchanged" } });
        expect(state.calls).toEqual([`tool_${count - 1}`, `tool_${count - 1}`]);
        expect(execute).toHaveBeenCalledWith(
          expect.objectContaining({
            args: { value: "ok" },
            route: expect.objectContaining({
              connectorId: "mcp",
              resourceId: "server-1",
              toolName: `tool_${count - 1}`,
            }),
          }),
          expect.objectContaining({ botId: "bot-1", spaceId: "w1", userId: "u1" }),
        );
      } finally {
        await mcp.close();
      }
    },
  );

  it("searches, loads, validates, authorizes, and executes one large-catalog tool", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      calls: [] as string[],
      tools: Array.from({ length: 30 }, (_, index) => ({
        name: `tool_${String(index).padStart(2, "0")}`,
        description: index === 29 ? "Find the final report" : `Utility ${index}`,
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
          additionalProperties: false,
        },
      })),
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const [search, load, execute] = await connector.discoverTools(context);
    const collect = async (call: Parameters<McpConnector["execute"]>[0]) => {
      const events: unknown[] = [];
      for await (const event of connector.execute(call as never, context)) events.push(event);
      return events;
    };

    const searched = await collect({
      tool: search!.name,
      args: { query: "final report", limit: 2 },
      executionId: "search",
      route: search!.route,
    });
    expect(searched).toEqual([
      {
        type: "result",
        data: {
          tools: [
            {
              id: "server-1:tool_29",
              name: "mcp__demo__tool_29",
              description: "Find the final report",
              readOnly: false,
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(searched)).not.toContain("inputSchema");

    const indexed = await collect({
      tool: search!.name,
      args: {},
      executionId: "index",
      route: search!.route,
    });
    expect(indexed).toEqual([
      {
        type: "result",
        data: {
          index: [
            {
              group: "demo",
              names: Array.from(
                { length: 30 },
                (_, index) => `tool_${String(index).padStart(2, "0")}`,
              ),
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(indexed)).not.toContain("inputSchema");
    expect(search!.description).toContain("demo:");
    expect(search!.description).toContain("tool_00");

    const expanded = await collect({
      tool: search!.name,
      args: { group: "demo" },
      executionId: "group",
      route: search!.route,
    });
    expect(expanded).toEqual([
      {
        type: "result",
        data: {
          group: "demo",
          names: Array.from({ length: 30 }, (_, index) => `tool_${String(index).padStart(2, "0")}`),
        },
      },
    ]);

    const loaded = await collect({
      tool: load!.name,
      args: { id: "server-1:tool_29" },
      executionId: "load",
      route: load!.route,
    });
    expect(loaded).toEqual([
      expect.objectContaining({
        type: "result",
        data: expect.objectContaining({
          id: "server-1:tool_29",
          inputSchema: expect.objectContaining({ required: ["value"] }),
        }),
      }),
    ]);

    await expect(
      connector.resolveCall(
        {
          tool: execute!.name,
          args: { id: "mcp__demo__missing", arguments: { value: "x" } },
          executionId: "unknown",
          route: execute!.route,
        },
        context,
      ),
    ).rejects.toThrow("unknown or not authorized");
    await expect(
      connector.resolveCall(
        {
          tool: execute!.name,
          args: { id: "server-1:tool_29", arguments: {} },
          executionId: "invalid",
          route: execute!.route,
        },
        context,
      ),
    ).rejects.toThrow("arguments are invalid");

    await expect(
      connector.resolveCall(
        { tool: "mcp__demo__missing", args: { value: "ok" }, executionId: "watch-unknown" },
        context,
      ),
    ).rejects.toThrow("unknown or not authorized");
    await expect(
      connector.resolveCall(
        { tool: "mcp__demo__tool_29", args: {}, executionId: "watch-invalid" },
        context,
      ),
    ).rejects.toThrow("arguments are invalid");
    await expect(
      connector.resolveCall(
        { tool: "mcp__demo__tool_29", args: { value: "ok" }, executionId: "watch" },
        context,
      ),
    ).resolves.toMatchObject({
      tool: { name: "mcp__demo__tool_29", readOnly: undefined },
      call: {
        tool: "mcp__demo__tool_29",
        args: { value: "ok" },
        route: { connectorId: "mcp", resourceId: "server-1", toolName: "tool_29" },
      },
    });

    const resolved = await connector.resolveCall(
      {
        tool: execute!.name,
        args: { id: "server-1:tool_29", arguments: { value: "ok" } },
        executionId: "execute",
        route: execute!.route,
      },
      context,
    );
    expect(resolved).toMatchObject({
      tool: { name: "mcp__demo__tool_29" },
      call: {
        tool: "mcp__demo__tool_29",
        args: { value: "ok" },
        route: { connectorId: "mcp", resourceId: "server-1", toolName: "tool_29" },
      },
    });
    expect(await collect(resolved!.call)).toMatchObject([{ type: "result" }]);
    expect(state.calls).toEqual(["tool_29"]);
    prisma.botMcpServer.findMany.mockResolvedValue([
      { ...ASSIGNMENT, allowAllTools: false, allowedTools: [] },
    ]);
    await expect(
      connector.resolveCall(
        { tool: "mcp__demo__tool_29", args: { value: "ok" }, executionId: "watch-denied" },
        context,
      ),
    ).rejects.toThrow("unknown or not authorized");
    await connector.close();
  });

  it("fails a listed tool with its server's reason once the server stops listing", async () => {
    const state = { failNext: false, initializations: 0, ttlMs: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, name: "Demo" } };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: async () => [assignment],
        findFirst: async () => assignment,
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const resolve = (id: string) =>
      connector.resolveCall(
        {
          tool: "mcp_execute_tool",
          args: { id, arguments: {} },
          executionId: id,
          route: { connectorId: "mcp", toolName: CATALOG_EXECUTE },
        },
        context,
      );
    const load = async (withCatalogSchemas?: boolean) => {
      const events: unknown[] = [];
      const route = { connectorId: "mcp", toolName: CATALOG_LOAD };
      const call = { tool: "mcp_load_tool", args: { id: "server-1:echo" }, executionId: "load" };
      for await (const event of connector.execute({ ...call, route, withCatalogSchemas }, context))
        events.push(event);
      return events;
    };
    try {
      await expect(resolve("server-1:echo")).resolves.toMatchObject({
        tool: { name: "mcp__demo__echo" },
      });

      state.failNext = true;
      const unavailable = /^MCP server "Demo" is unavailable: HTTP 500: .*boom/;
      await expect(resolve("server-1:echo")).rejects.toThrow(unavailable);
      await expect(resolve("mcp__demo__echo")).rejects.toThrow(unavailable);
      expect(await load()).toEqual([
        { type: "error", message: expect.stringMatching(unavailable) },
      ]);
      // find_tool asks every catalog, so its lookup stays a plain miss.
      expect(await load(true)).toEqual([
        { type: "error", message: expect.stringContaining("unknown or not authorized") },
      ]);
      await expect(resolve("server-2:echo")).rejects.toThrow("unknown or not authorized");
    } finally {
      await connector.close();
    }
  });

  it("executes authoritative MCP tools whose names match catalog controls", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      calls: [] as string[],
      tools: ["__catalog_search", "__catalog_load", "__catalog_execute"].map((name) => ({
        name,
        inputSchema: { type: "object" },
      })),
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;

    for (const tool of await connector.discoverTools(context)) {
      const call = { tool: tool.name, args: {}, executionId: tool.name, route: tool.route };
      await expect(connector.resolveCall(call, context)).resolves.toBeUndefined();
      const events = [];
      for await (const event of connector.execute(call, context)) events.push(event);
      expect(events).toMatchObject([{ type: "result" }]);
    }
    expect(state.calls).toEqual(["__catalog_search", "__catalog_load", "__catalog_execute"]);
    await connector.close();
  });

  it("gives a bot without an assignment every tool of a server shared with all agents", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      calls: [] as string[],
      tools: [{ name: "list_sites", inputSchema: { type: "object" } }],
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const shared = { ...SERVER, allBots: true };
    const prisma = {
      mcpServer: {
        findMany: vi.fn().mockResolvedValue([shared]),
        findFirst: vi.fn().mockResolvedValue(shared),
      },
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([]),
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;

    const [tool] = await connector.discoverTools(context);
    expect(tool).toMatchObject({ name: "mcp__demo__list_sites" });
    expect(prisma.mcpServer.findMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        enabled: true,
        allBots: true,
        OR: expect.arrayContaining([expect.objectContaining({ userId: "u1" })]),
        assignments: { none: { botId: "bot-1", spaceId: "w1", userId: "u1" } },
      }),
    });
    const events = [];
    const call = { tool: tool!.name, args: {}, executionId: "call", route: tool!.route };
    for await (const event of connector.execute(call, context)) events.push(event);
    expect(events).toMatchObject([{ type: "result" }]);
    expect(prisma.mcpServer.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "server-1",
        allBots: true,
        OR: expect.arrayContaining([expect.objectContaining({ userId: "u1" })]),
      }),
    });
    expect(state.calls).toEqual(["list_sites"]);
    await connector.close();
  });

  it.each([
    { status: 401, oauthError: "invalid_token" },
    { status: 403, oauthError: "insufficient_scope" },
  ])(
    "logs a tool's HTTP $status OAuth rejection after a successful list",
    async ({ status, oauthError }) => {
      const fetch = mcpFetch({ failNext: false, initializations: 0 });
      const bearers: (string | null)[] = [];
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.method === "POST" && (await request.json()).method === "tools/call") {
          bearers.push(request.headers.get("authorization"));
          return new Response("private response", {
            status,
            headers: {
              "WWW-Authenticate": `Bearer error="${oauthError}", error_description="private detail"`,
            },
          });
        }
        return fetch(input, init);
      });
      const issuer = "https://auth.example.test";
      const provider = new StoredMcpOAuthProvider(
        SERVER.id,
        {
          oauth: {
            redirectUri: "https://app.example.test/callback",
            tokens: { access_token: "fake-access", token_type: "bearer" },
            clientInformation: { client_id: "fake-client", issuer },
            discoveryState: {
              authorizationServerUrl: issuer,
              resourceMetadata: { resource: SERVER.endpoint, authorization_servers: [issuer] },
              authorizationServerMetadata: {
                issuer,
                authorization_endpoint: `${issuer}/authorize`,
                token_endpoint: `${issuer}/token`,
                response_types_supported: ["code"],
              },
            },
          },
        },
        async () => undefined,
      );
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const connector = new McpConnector(
        {
          mcpServer: { ...NO_SHARED_SERVERS, updateMany },
          spacePolicy: { findUnique: async () => null },
          botMcpServer: {
            findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
            findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
          },
        } as never,
        {} as never,
        { network: TEST_NETWORK },
        { providerFor: vi.fn().mockResolvedValue(provider) } as unknown as McpOAuthBroker,
      );
      const scope = { spaceId: "w1", userId: "u1" };
      const context = { ...scope, botId: "bot-1", signal: new AbortController().signal } as never;
      const debug = vi.spyOn(getLogger(), "debug");
      try {
        expect(await connector.probe(SERVER as never, scope)).toMatchObject({
          status: "ok",
          toolCount: 1,
        });
        const [tool] = await connector.discoverTools(context);
        expect(tool).toMatchObject({ name: "mcp__demo__echo" });
        const events = [];
        for await (const event of connector.execute(
          { tool: tool!.name, args: {}, executionId: "call", route: tool!.route },
          context,
        ))
          events.push(event);
        expect(updateMany.mock.calls.at(-1)?.[0].data.healthStatus).toBe("error");
        expect(bearers).toEqual(["Bearer fake-access"]);
        expect(events).toEqual([
          {
            type: "error",
            message: "MCP authorization expired. Reconnect this server in MCP settings.",
          },
        ]);
        expect(debug).toHaveBeenCalledWith("mcp.oauth.challenge", { status, oauthError });
      } finally {
        debug.mockRestore();
        await connector.close();
      }
    },
  );

  it.each([
    ["renews it and connects", { access_token: "fake-renewed", token_type: "bearer" }, true],
    ["asks for a reconnect when it cannot be renewed", undefined, false],
  ])(
    "when the server rejects an unexpired token with a JSON-RPC error, %s",
    async (_, renewed, connects) => {
      const state = { failNext: false, initializations: 0 };
      const healthy = mcpFetch(state);
      const provider = new StoredMcpOAuthProvider(
        "server-1",
        {
          oauth: {
            tokens: {
              access_token: "fake-revoked",
              refresh_token: "fake-refresh",
              token_type: "bearer",
            },
          },
        },
        async () => undefined,
        { refresh: async () => ({ tokens: renewed, obtainedAt: Date.now() }) },
      );
      const connector = new McpConnector(
        {
          mcpServer: { ...NO_SHARED_SERVERS, updateMany: vi.fn(async () => ({ count: 1 })) },
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
        } as never,
        {} as never,
        {
          network: {
            resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
            fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
              const request = new Request(input, init);
              if (request.headers.get("authorization") !== "Bearer fake-revoked")
                return healthy(input, init);
              const { id } = (await request.json()) as { id?: number };
              return Response.json({
                jsonrpc: "2.0",
                id,
                error: { code: -32302, message: "Token is no longer active" },
              });
            }),
          },
        },
        {
          providerFor: vi.fn().mockResolvedValue(provider),
          defaultClientSecrets: () => [],
        } as unknown as McpOAuthBroker,
      );
      const error = vi.spyOn(getLogger(), "error");
      try {
        const tools = await connector.discoverTools({
          spaceId: "w1",
          userId: "u1",
          botId: "bot-1",
          signal: new AbortController().signal,
        } as never);
        expect(error).not.toHaveBeenCalled();
        if (connects) {
          expect(tools).not.toEqual(unavailableOnly());
          expect(state.initializations).toBe(1);
        } else {
          expect(tools).toEqual(unavailableOnly());
          expect(tools[0]?.description).toContain("Reconnect this server");
          expect(await provider.tokens()).toBeUndefined();
        }
      } finally {
        vi.restoreAllMocks();
        await connector.close();
      }
    },
  );

  describe("an expired sign-in found during a run", () => {
    const rejected = () =>
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const { id } = (await new Request(input, init).json()) as { id?: number };
        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32302, message: "Token is no longer active" },
        });
      });
    const expiredProvider = () =>
      new StoredMcpOAuthProvider(
        "server-1",
        {
          oauth: {
            tokens: {
              access_token: "fake-revoked",
              refresh_token: "fake-refresh",
              token_type: "bearer",
            },
          },
        },
        async () => undefined,
        { refresh: async () => ({ tokens: undefined, obtainedAt: Date.now() }) },
      );
    async function discover(
      prisma: Record<string, unknown>,
      events: { append: ReturnType<typeof vi.fn>; notify?: ReturnType<typeof vi.fn> },
    ) {
      const connector = new McpConnector(
        {
          run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
          ...prisma,
        } as never,
        {} as never,
        {
          network: {
            resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
            fetch: rejected(),
          },
          events: events as never,
        },
        {
          providerFor: vi.fn().mockResolvedValue(expiredProvider()),
          defaultClientSecrets: () => [],
        } as unknown as McpOAuthBroker,
      );
      try {
        return await connector.discoverTools({
          spaceId: "w1",
          userId: "u1",
          botId: "bot-1",
          runId: "run-1",
          signal: new AbortController().signal,
        } as never);
      } finally {
        await connector.close();
      }
    }
    const assigned = {
      mcpServer: { ...NO_SHARED_SERVERS, updateMany: vi.fn(async () => ({ count: 1 })) },
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
    };

    afterEach(() => {
      vi.mocked(reportExpiredMcpSignIn).mockClear();
    });

    it("reports the failure of a server assigned to the bot", async () => {
      const tools = await discover(assigned, { append: vi.fn(), notify: vi.fn() });
      expect(tools).toEqual(unavailableOnly());
      expect(reportExpiredMcpSignIn).toHaveBeenCalledTimes(1);
      expect(reportExpiredMcpSignIn).toHaveBeenCalledWith(
        expect.objectContaining({ events: expect.anything() }),
        expect.objectContaining({ runId: "run-1", botId: "bot-1" }),
        SERVER,
      );
    });

    it("reports nothing for a server shared with every bot", async () => {
      await discover(
        {
          mcpServer: {
            findMany: vi.fn().mockResolvedValue([SERVER]),
            updateMany: vi.fn(async () => ({ count: 1 })),
          },
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: vi.fn().mockResolvedValue([]) },
        },
        { append: vi.fn(), notify: vi.fn() },
      );
      expect(reportExpiredMcpSignIn).not.toHaveBeenCalled();
    });
  });

  it.each(["localhost", "127.0.0.1", "[::1]"])(
    "blocks OAuth rediscovery to HTTP %s after invalid_client from a public server",
    async (host) => {
      const requests: Array<{ method: string; url: string }> = [];
      const metadataUrl = `http://${host}:8123/private-probe`;
      const provider = new StoredMcpOAuthProvider(
        "server-1",
        {
          oauth: {
            redirectUri: "https://app.example.test/mcp/oauth/callback",
            tokens: {
              access_token: "fake-stale-access",
              refresh_token: "fake-refresh",
              token_type: "bearer",
            },
            clientInformation: { client_id: "fake-client" },
            discoveryState: {
              authorizationServerUrl: "https://auth.example.test",
              resourceMetadata: {
                resource: SERVER.endpoint,
                authorization_servers: ["https://auth.example.test"],
              },
              authorizationServerMetadata: {
                issuer: "https://auth.example.test",
                authorization_endpoint: "https://auth.example.test/authorize",
                token_endpoint: "https://auth.example.test/token",
                response_types_supported: ["code"],
              },
            },
          },
        },
        async () => undefined,
      );
      const invalidate = vi.spyOn(provider, "invalidateCredentials");
      const connector = new McpConnector(
        {
          mcpServer: NO_SHARED_SERVERS,
          spacePolicy: { findUnique: async () => null },
          botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
        } as never,
        {} as never,
        {
          network: {
            resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
            fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
              const request = new Request(input, init);
              const url = logicalHref(input, init);
              requests.push({ method: request.method, url });
              if (url === SERVER.endpoint) {
                return new Response(null, {
                  status: 401,
                  headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"` },
                });
              }
              if (url === "https://auth.example.test/token") {
                return Response.json({ error: "invalid_client" }, { status: 400 });
              }
              return new Response(null, { status: 404 });
            }),
          },
        },
        {
          providerFor: vi.fn().mockResolvedValue(provider),
          defaultClientSecrets: () => [],
        } as unknown as McpOAuthBroker,
      );

      try {
        await expect(
          connector.discoverTools({
            spaceId: "w1",
            userId: "u1",
            botId: "bot-1",
            signal: new AbortController().signal,
          } as never),
        ).resolves.toEqual(unavailableOnly());

        expect(requests.slice(0, 2).map((request) => `${request.method} ${request.url}`)).toEqual([
          `POST ${SERVER.endpoint}`,
          "POST https://auth.example.test/token",
        ]);
        expect(invalidate).toHaveBeenCalledWith("all");
        expect(requests.some((request) => request.url === metadataUrl)).toBe(false);
        // The endpoint-origin compatibility retry remains allowed, through remote policy.
        expect(
          requests.some((request) => request.url === "https://mcp.example.test/private-probe"),
        ).toBe(true);
        expect(requests.every((request) => new URL(request.url).protocol === "https:")).toBe(true);
      } finally {
        await connector.close();
      }
    },
  );

  it("connects to an explicitly configured localhost HTTP server", async () => {
    const state = { failNext: false, initializations: 0 };
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp" },
    };
    vi.stubGlobal("fetch", mcpFetch(state, "http://localhost:8123/api/mcp"));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      allowPrivateEndpoint: true,
    });

    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);

    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    await connector.close();
  });

  it("sends stored credentials to an explicitly configured localhost HTTP server", async () => {
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
    };
    vi.stubGlobal("fetch", mcpFetch(state, "http://localhost:8123/api/mcp"));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
    };
    const connector = new McpConnector(
      prisma as never,
      {
        load: vi
          .fn()
          .mockReturnValue(
            JSON.stringify({ secret: "local-token", headers: { "X-Api-Key": "local-key" } }),
          ),
      } as never,
      { allowPrivateEndpoint: true },
    );

    await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);

    expect(state.headers[0]?.authorization).toBe("Bearer local-token");
    expect(state.headers[0]?.["x-api-key"]).toBe("local-key");
    await connector.close();
  });

  it("attaches OAuth credentials and retries 401 refresh on an explicitly configured loopback HTTP server", async () => {
    const endpoint = "http://127.0.0.1:4312/mcp";
    const state = { failNext: false, initializations: 0, headers: [] as Record<string, string>[] };
    const baseFetch = mcpFetch(state, endpoint);
    const seenAuth: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const auth = request.headers.get("authorization");
        seenAuth.push(auth);
        if (auth !== "Bearer fresh-loopback-token") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer resource_metadata="http://127.0.0.1:4312/.well-known/oauth-protected-resource/mcp"`,
            },
          });
        }
        return baseFetch(input, init);
      }),
    );
    const material = {
      oauth: {
        redirectUri: "http://127.0.0.1:3000/mcp/oauth/callback",
        clientInformation: { client_id: "loopback-client" },
        discoveryState: {
          authorizationServerUrl: "http://127.0.0.1:4312",
          resourceMetadata: {
            resource: endpoint,
            authorization_servers: ["http://127.0.0.1:4312"],
          },
          authorizationServerMetadata: {
            issuer: "http://127.0.0.1:4312",
            authorization_endpoint: "http://127.0.0.1:4312/authorize",
            token_endpoint: "http://127.0.0.1:4312/token",
            response_types_supported: ["code"],
          },
        },
        tokens: {
          access_token: "stale-loopback-token",
          refresh_token: "loopback-refresh",
          token_type: "Bearer",
          expires_in: 3600,
        },
        obtainedAt: Date.now(),
      },
    };
    const provider = new StoredMcpOAuthProvider("server-1", material, async () => undefined, {
      allowPrivateEndpoint: true,
      refresh: async () => ({
        tokens: {
          access_token: "fresh-loopback-token",
          refresh_token: "loopback-refresh-2",
          token_type: "Bearer",
          expires_in: 3600,
        },
        obtainedAt: Date.now(),
      }),
    });
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint, secretId: "secret-1" },
    };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
    };
    const oauth = {
      providerFor: vi.fn().mockResolvedValue(provider),
      defaultClientSecrets: () => [],
    };
    const connector = new McpConnector(
      prisma as never,
      { load: vi.fn().mockResolvedValue(JSON.stringify(material)) } as never,
      { allowPrivateEndpoint: true },
      oauth as unknown as McpOAuthBroker,
    );

    try {
      const tools = await connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never);

      expect(oauth.providerFor).toHaveBeenCalledOnce();
      expect(seenAuth[0]).toBe("Bearer stale-loopback-token");
      expect(seenAuth).toContain("Bearer fresh-loopback-token");
      expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    } finally {
      await connector.close();
    }
  });

  it("does not resolve OAuth credentials for a loopback HTTP server without allowPrivateEndpoint", async () => {
    const endpoint = "http://127.0.0.1:4312/mcp";
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const localAssignment = {
      ...ASSIGNMENT,
      server: { ...SERVER, endpoint, secretId: "secret-1" },
    };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
    };
    const oauth = {
      providerFor: vi.fn(),
      defaultClientSecrets: () => [],
    };
    const connector = new McpConnector(
      prisma as never,
      { load: vi.fn().mockResolvedValue(JSON.stringify({ oauth: {} })) } as never,
      { network: { fetch, resolveHostname: async () => [{ address: "127.0.0.1", family: 4 }] } },
      oauth as unknown as McpOAuthBroker,
    );

    try {
      const tools = await connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never);

      expect(tools).toEqual(unavailableOnly());
      expect(oauth.providerFor).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await connector.close();
    }
  });

  it("evicts a session after a failed call so the next call reconnects instead of reusing a dead session", async () => {
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const call = {
      tool: "mcp__demo__echo",
      args: {},
      route: { connectorId: "mcp", resourceId: "server-1", toolName: "echo" },
    } as never;

    const tools = await connector.discoverTools(context);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    expect(state.initializations).toBe(1);

    state.failNext = true;
    const failed: unknown[] = [];
    for await (const event of connector.execute(call, context)) failed.push(event);
    expect(failed).toMatchObject([{ type: "error" }]);

    state.failNext = false;
    const events: unknown[] = [];
    for await (const event of connector.execute(call, context)) events.push(event);
    expect(events).toMatchObject([{ type: "result" }]);
    expect(state.initializations).toBe(2);

    await connector.close();
  });

  it.each([
    ["the server's own error", 1],
    ["a cancelled run", 1],
    ["a cancelled run and a disconnect", 2],
  ] as const)(
    "reuses only a healthy session after a call fails with %s",
    async (scenario, initializations) => {
      const state = {
        failNext: false,
        initializations: 0,
        rpcError: false,
        holdCalls: false,
        calls: [] as string[],
      };
      vi.stubGlobal("fetch", mcpFetch(state));
      const prisma = {
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: {
          findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
          findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
        },
      };
      const connector = new McpConnector(prisma as never, {} as never, {
        network: TEST_NETWORK,
      });
      const contextWith = (signal: AbortSignal) =>
        ({ spaceId: "w1", userId: "u1", botId: "bot-1", signal }) as never;
      const call = {
        tool: "mcp__demo__echo",
        args: {},
        route: { connectorId: "mcp", resourceId: "server-1", toolName: "echo" },
      } as never;

      await connector.discoverTools(contextWith(new AbortController().signal));
      expect(state.initializations).toBe(1);

      const run = new AbortController();
      const callTool = vi.spyOn(McpSession.prototype, "callTool");
      if (scenario !== "the server's own error") state.holdCalls = true;
      else state.rpcError = true;
      const failed: unknown[] = [];
      const failing = (async () => {
        for await (const event of connector.execute(call, contextWith(run.signal)))
          failed.push(event);
      })();
      if (state.holdCalls) {
        await vi.waitFor(() => expect(state.calls).toEqual(["echo"]));
        if (scenario === "a cancelled run and a disconnect") {
          const session = callTool.mock.contexts[0] as McpSession;
          await session.client.close();
        }
        run.abort(new Error("Run cancelled"));
      }
      await failing;
      expect(failed).toMatchObject([{ type: "error" }]);

      state.holdCalls = false;
      state.rpcError = false;
      const events: unknown[] = [];
      for await (const event of connector.execute(call, contextWith(new AbortController().signal)))
        events.push(event);
      expect(events).toMatchObject([{ type: "result" }]);
      expect(state.initializations).toBe(initializations);

      await connector.close();
    },
  );

  it("restarts a server silent for the whole tool timeout, but not one a later call replaced", async () => {
    vi.useFakeTimers();
    const state = { failNext: false, initializations: 0, holdCalls: true, calls: [] as string[] };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const execute = async () => {
      const events: unknown[] = [];
      for await (const event of connector.execute(
        {
          tool: "mcp__demo__echo",
          args: {},
          route: { connectorId: "mcp", resourceId: "server-1", toolName: "echo" },
        } as never,
        context,
      ))
        events.push(event);
      return events;
    };
    try {
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      // Two calls hang on the first session; the second starts halfway through the first's wait.
      const first = execute();
      await vi.waitFor(() => expect(state.calls).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(MCP_TOOL_TIMEOUT_MS / 2);
      const second = execute();
      await vi.waitFor(() => expect(state.calls).toHaveLength(2));
      await vi.advanceTimersByTimeAsync(MCP_TOOL_TIMEOUT_MS / 2);
      expect(await first).toMatchObject([{ type: "error" }]);

      // The hung session was dropped, so the next call starts a fresh one.
      state.holdCalls = false;
      expect(await execute()).toMatchObject([{ type: "result" }]);
      expect(state.initializations).toBe(2);

      // The second call times out on the old session and leaves the fresh one alone.
      await vi.advanceTimersByTimeAsync(MCP_TOOL_TIMEOUT_MS);
      expect(await second).toMatchObject([{ type: "error" }]);
      expect(await execute()).toMatchObject([{ type: "result" }]);
      expect(state.initializations).toBe(2);
    } finally {
      await connector.close();
      vi.useRealTimers();
    }
  });

  it("retries a call once on a fresh session when the server expired the cached one", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      calls: [] as string[],
      sessionNotFound: 0,
      rejectedRequests: [] as string[],
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const call = {
      tool: "mcp__demo__echo",
      args: {},
      route: { connectorId: "mcp", resourceId: "server-1", toolName: "echo" },
    } as never;

    await connector.discoverTools(context);
    state.sessionNotFound = 1;
    const events: unknown[] = [];
    for await (const event of connector.execute(call, context)) events.push(event);
    expect(events).toMatchObject([{ type: "result" }]);
    expect(state.initializations).toBe(2);
    expect(state.calls).toEqual(["echo"]);

    expect(state.rejectedRequests).toEqual(["tools/call"]);

    // A server that keeps forgetting the session gets one retry, not a loop.
    state.sessionNotFound = 2;
    const failed: unknown[] = [];
    for await (const event of connector.execute(call, context)) failed.push(event);
    expect(failed).toMatchObject([{ type: "error" }]);
    expect(state.initializations).toBe(3);
    expect(state.rejectedRequests).toEqual(["tools/call", "tools/call", "tools/call"]);
    expect(state.sessionNotFound).toBe(0);
    expect(state.calls).toEqual(["echo"]);

    await connector.close();
  });

  it.each([false, true])(
    "reloads the current secret while the old row exists (rotates again: %s)",
    async (rotatesAgain) => {
      const state = {
        failNext: false,
        initializations: 0,
        headers: [] as Record<string, string>[],
      };
      const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: "old" } };
      let current = "old";
      let changed: ((ref: string) => void) | undefined;
      const fetch = mcpFetch(state);
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        if (
          request.method === "POST" &&
          request.headers.get("authorization") === "Bearer old-token"
        ) {
          current = "new";
          changed?.("old");
        }
        return fetch(input, init);
      });
      const prisma = {
        spacePolicy: { findUnique: async () => null },
        botMcpServer: { findMany: vi.fn().mockResolvedValue([assignment]) },
        mcpServer: {
          ...NO_SHARED_SERVERS,
          findFirst: vi.fn(async () => {
            const secretId = current;
            if (rotatesAgain && current === "new") current = "latest";
            return { secretId };
          }),
        },
        // Cleanup of the superseded row is asynchronous; both rows can still be read.
        secret: {
          findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            ciphertext: where.id,
          })),
        },
      };
      const connector = new McpConnector(
        prisma as never,
        {
          onChange: (listener: (ref: string) => void) => {
            changed = listener;
            return () => {};
          },
          load: async (ref: string) =>
            JSON.stringify({ headers: { Authorization: `Bearer ${ref}-token` } }),
        } as never,
        { network: TEST_NETWORK },
      );
      const error = vi.spyOn(getLogger(), "error");
      try {
        const tools = await connector.discoverTools({
          spaceId: "w1",
          userId: "u1",
          botId: "bot-1",
          signal: new AbortController().signal,
        } as never);
        if (rotatesAgain) {
          expect(tools).toEqual(unavailableOnly());
          expect(error).not.toHaveBeenCalledWith(
            "mcp.discovery.failed",
            expect.anything(),
            expect.anything(),
          );
          expect(state.initializations).toBe(2);
          return;
        }
        expect(tools.map((tool) => tool.name)).toContain("mcp__demo__echo");
        expect(state.initializations).toBe(2);
        expect(state.headers.at(-1)?.authorization).toBe("Bearer new-token");
        // A follow-up operation sharing the assignment must retain the recovered session.
        const again = await connector.discoverTools({
          spaceId: "w1",
          userId: "u1",
          botId: "bot-1",
          signal: new AbortController().signal,
        } as never);
        expect(again.map((tool) => tool.name)).toContain("mcp__demo__echo");
        expect(state.initializations).toBe(2);
      } finally {
        error.mockRestore();
        await connector.close();
      }
    },
  );

  it("still reports a server whose current secret record cannot be read", async () => {
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: "old" } };
    const connector = new McpConnector(
      {
        spacePolicy: { findUnique: async () => null },
        botMcpServer: { findMany: vi.fn(async () => [assignment]) },
        mcpServer: {
          ...NO_SHARED_SERVERS,
          findFirst: vi.fn(async () => ({ secretId: "new" })),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        secret: { findFirst: vi.fn(async () => null) },
      } as never,
      { load: vi.fn() } as never,
      { network: TEST_NETWORK },
    );
    const error = vi.spyOn(getLogger(), "error");
    try {
      expect(
        await connector.discoverTools({
          spaceId: "w1",
          userId: "u1",
          botId: "bot-1",
          signal: new AbortController().signal,
        } as never),
      ).toEqual(unavailableOnly());
      expect(error).toHaveBeenCalledWith(
        "mcp.discovery.failed",
        expect.anything(),
        expect.anything(),
      );
    } finally {
      error.mockRestore();
      await connector.close();
    }
  });

  it("reconnects with the rotated secret when a session expires during refresh", async () => {
    const state = {
      failNext: false,
      initializations: 0,
      sessionNotFound: 0,
      headers: [] as Record<string, string>[],
    };
    const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: "old" } };
    let current = "old";
    const materials = {
      old: { oauth: { tokens: { access_token: "old-token", token_type: "Bearer" } } },
      new: { oauth: { tokens: { access_token: "new-token", token_type: "Bearer" } } },
    };
    const fetch = mcpFetch(state);
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (state.sessionNotFound && request.method === "POST") current = "new";
      return fetch(input, init);
    });
    const prisma = {
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([assignment]),
        findFirst: vi.fn().mockResolvedValue(assignment),
      },
      mcpServer: { ...NO_SHARED_SERVERS, findFirst: vi.fn(async () => ({ secretId: current })) },
      secret: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === current ? { id: current, ciphertext: current } : null,
        ),
      },
    };
    const oauth = {
      providerFor: vi.fn(
        async (_server: unknown, _context: unknown, loaded: { material: OAuthMaterial }) =>
          loaded.material.oauth
            ? new StoredMcpOAuthProvider("server-1", loaded.material, async () => undefined)
            : undefined,
      ),
    };
    const connector = new McpConnector(
      prisma as never,
      {
        load: vi.fn(async (ref: keyof typeof materials) => JSON.stringify(materials[ref])),
      } as never,
      { network: TEST_NETWORK },
      oauth as unknown as McpOAuthBroker,
    );
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    const call = {
      tool: "mcp__demo__echo",
      args: {},
      route: { connectorId: "mcp", resourceId: "server-1", toolName: "echo" },
    } as never;
    try {
      await connector.discoverTools(context);
      state.sessionNotFound = 1;
      const events: unknown[] = [];
      for await (const event of connector.execute(call, context)) events.push(event);
      expect(events).toMatchObject([{ type: "result" }]);
      expect(state.initializations).toBe(2);
      expect(state.headers.at(-1)?.authorization).toBe("Bearer new-token");
    } finally {
      await connector.close();
    }
  });

  it.each(["changed configuration", "missing replacement secret"])(
    "does not connect with a stale server when the %s prevents loading credentials",
    async (scenario) => {
      const assignment = { ...ASSIGNMENT, server: { ...SERVER, secretId: "old" } };
      const network = { ...TEST_NETWORK, fetch: vi.fn() };
      const load = vi.fn();
      const prisma = {
        spacePolicy: { findUnique: async () => null },
        mcpServer: {
          findFirst: vi.fn(async ({ where }: { where: { revision: number } }) =>
            scenario === "changed configuration" && where.revision === 1
              ? null
              : { secretId: "new" },
          ),
        },
        secret: { findFirst: vi.fn().mockResolvedValue(null) },
      };
      const sessions = new McpSessions(prisma as never, { load } as never, { network });
      const context = {
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never;
      try {
        await expect(
          sessions.connectSession(assignment.server as never, context, () => undefined),
        ).rejects.toThrow(
          scenario === "changed configuration"
            ? "MCP server changed while connecting"
            : "Secret changed during MCP connection; retry",
        );
        expect(prisma.mcpServer.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ revision: 1 }) }),
        );
        expect(load).not.toHaveBeenCalled();
        expect(network.fetch).not.toHaveBeenCalled();
      } finally {
        await sessions.close();
      }
    },
  );

  it("retries concurrent calls on an expired session without closing in-flight requests", async () => {
    const state = { failNext: false, initializations: 0, calls: [] as string[] };
    const fetch = mcpFetch(state);
    const bothStarted = deferred();
    const reconnected = deferred();
    let expiredCalls = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "POST") {
        const message = JSON.parse(await request.clone().text());
        if (message.method === "initialize" && state.initializations === 1) reconnected.resolve();
        if (message.method === "tools/call" && expiredCalls < 2) {
          expiredCalls += 1;
          if (expiredCalls === 1) await bothStarted.promise;
          else {
            bothStarted.resolve();
            await reconnected.promise;
          }
          return new Response("Session not found", { status: 404 });
        }
      }
      return fetch(input, init);
    });
    const connector = new McpConnector(
      {
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: {
          findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
          findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
        },
      } as never,
      {} as never,
      { network: TEST_NETWORK },
    );
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    try {
      await connector.discoverTools(context);
      const execute = async (toolName: string) => {
        const events = [];
        for await (const event of connector.execute(
          {
            tool: `mcp__demo__${toolName}`,
            args: {},
            executionId: toolName,
            route: { connectorId: "mcp", resourceId: "server-1", toolName },
          },
          context,
        ))
          events.push(event);
        return events;
      };
      const results = await Promise.all([execute("first"), execute("second")]);
      expect(results).toMatchObject([[{ type: "result" }], [{ type: "result" }]]);
      expect(expiredCalls).toBe(2);
      expect(state.initializations).toBe(2);
      expect(state.calls.sort()).toEqual(["first", "second"]);
    } finally {
      await connector.close();
    }
  });

  it("lets a running call finish when another run's discovery times out on its session", async () => {
    const state = { failNext: false, initializations: 0, calls: [] as string[], ttlMs: 0 };
    const fetch = mcpFetch(state);
    let lists = 0;
    const callArrived = deferred();
    const callReleased = deferred();
    const listReleased = deferred();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "POST") {
        const message = JSON.parse(await request.clone().text());
        if (message.method === "tools/call") {
          callArrived.resolve();
          await callReleased.promise;
        }
        if (message.method === "tools/list" && ++lists === 2) {
          // The server stops answering tools/list.
          await listReleased.promise;
          return new Response(null, { status: 202 });
        }
      }
      return fetch(input, init);
    });
    const connector = new McpConnector(
      {
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: {
          findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
          findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
        },
      } as never,
      {} as never,
      { network: TEST_NETWORK, discoveryTimeoutMs: 200 },
    );
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;
    try {
      await connector.discoverTools(context);
      const running = (async () => {
        const events = [];
        for await (const event of connector.execute(
          {
            tool: "mcp__demo__slow",
            args: {},
            executionId: "slow",
            route: { connectorId: "mcp", resourceId: "server-1", toolName: "slow" },
          },
          context,
        ))
          events.push(event);
        return events;
      })();
      await callArrived.promise;

      expect(await connector.discoverTools(context)).toMatchObject([
        { name: "mcp__demo__unavailable" },
      ]);
      callReleased.resolve();
      expect(await running).toMatchObject([{ type: "result" }]);
      expect(state.calls).toEqual(["slow"]);
      expect(state.initializations).toBe(1);
    } finally {
      listReleased.resolve();
      await connector.close();
    }
  });

  it("keeps a server's tools when discovery finds the cached session expired", async () => {
    const state = { failNext: false, initializations: 0, sessionNotFound: 0, ttlMs: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;

    await connector.discoverTools(context);
    state.sessionNotFound = 1;
    const tools = await connector.discoverTools(context);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    expect(state.initializations).toBe(2);

    await connector.close();
  });

  it.each([
    "Bad Request: Server not initialized",
    "Bad Request: No valid session ID",
    "Bad Request: No valid session ID provided",
    "Bad Request: No valid session ID or initialization request",
    "Bad Request: Mcp-Session-Id header is required",
    JSON.stringify({ error: { code: -32000, message: "Bad Request: Server not initialized" } }),
    "bad request: server not initialized",
  ])("retries a 400 that names the lost session, but not other bad requests (%s)", async (body) => {
    const state = {
      failNext: false,
      initializations: 0,
      sessionNotFound: 0,
      sessionNotFoundResponse: { status: 400, body },
      ttlMs: 0,
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn().mockResolvedValue([ASSIGNMENT]) },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const context = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never;

    await connector.discoverTools(context);
    state.sessionNotFound = 1;
    expect((await connector.discoverTools(context)).map((tool) => tool.name)).toEqual([
      "mcp__demo__echo",
    ]);
    expect(state.initializations).toBe(2);

    state.sessionNotFound = 1;
    state.sessionNotFoundResponse = { status: 400, body: "Bad Request: Invalid session parameter" };
    // Not retried: the server's tools are replaced by the stand-in that carries the reason.
    expect((await connector.discoverTools(context)).map((tool) => tool.name)).toEqual([
      "mcp__demo__unavailable",
    ]);
    expect(state.initializations).toBe(2);

    await connector.close();
  });

  it("does not reuse one session across workspaces", async () => {
    const state = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn().mockResolvedValue([ASSIGNMENT]),
        findFirst: vi.fn().mockResolvedValue(ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      network: TEST_NETWORK,
    });
    const contextFor = (spaceId: string, userId: string) =>
      ({ spaceId, userId, botId: "bot-1", signal: new AbortController().signal }) as never;

    await connector.discoverTools(contextFor("w1", "u1"));
    expect(state.initializations).toBe(1);

    await connector.discoverTools(contextFor("w1", "u2"));
    expect(state.initializations).toBe(2);

    await connector.discoverTools(contextFor("w2", "u1"));
    expect(state.initializations).toBe(3);

    await connector.discoverTools(contextFor("w1", "u1"));
    expect(state.initializations).toBe(3);

    await connector.close();
  });
});

describe("MCP connector tool list cache", () => {
  const context = {
    spaceId: "w1",
    userId: "u1",
    botId: "bot-1",
    signal: new AbortController().signal,
  } as never;

  function cachedConnector(state: Parameters<typeof mcpFetch>[0]) {
    vi.stubGlobal("fetch", mcpFetch(state));
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [ASSIGNMENT]),
        findFirst: vi.fn(async () => ASSIGNMENT),
      },
    };
    return new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
  }

  async function call(connector: McpConnector, tool = "echo") {
    const events: unknown[] = [];
    for await (const event of connector.execute(
      {
        tool: `mcp__demo__${tool}`,
        args: {},
        route: { connectorId: "mcp", resourceId: SERVER.id, toolName: tool },
      } as never,
      context,
    ))
      events.push(event);
    return events;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps direct names and catalog calls available when restoring a saved chat", async () => {
    const connector = cachedConnector({ initializations: 0, failNext: false });
    try {
      const resumed = await connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        traceId: "trace",
        operationId: "op",
        signal: new AbortController().signal,
        mcpDiscovery: "resume",
      });
      expect(resumed.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["mcp__demo__echo", "connectors_execute_tool"]),
      );
    } finally {
      await connector.close();
    }
  });

  it("offers discovery offline and rechecks authorization on catalog use", async () => {
    const state = { initializations: 0, failNext: false, lists: 0 };
    const fetch = mcpFetch(state);
    vi.stubGlobal("fetch", fetch);
    const other = {
      ...ASSIGNMENT,
      serverId: "other",
      server: { ...SERVER, id: "other", slug: "other", name: "private-source-label" },
    };
    const assigned = vi.fn(async () => [ASSIGNMENT, other]);
    const connector = new McpConnector(
      {
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: { findMany: assigned },
      } as never,
      {} as never,
      { network: TEST_NETWORK },
    );
    const ctx = {
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      traceId: "trace",
      operationId: "op",
      signal: new AbortController().signal,
      mcpDiscovery: "deferred" as const,
    };
    try {
      const [search, load, execute] = await connector.discoverTools(ctx);
      expect(JSON.stringify([search, load, execute])).not.toContain("private-source-label");
      expect(fetch).not.toHaveBeenCalled();
      const results = [];
      for await (const event of connector.execute(
        {
          tool: search!.name,
          route: search!.route,
          args: { group: "demo", query: "echo" },
          executionId: "search",
        },
        ctx,
      ))
        results.push(event);
      expect(results).toMatchObject([
        {
          type: "result",
          data: { tools: [{ id: "server-1:echo", inputSchema: { type: "object" } }] },
        },
      ]);
      expect(state.lists).toBe(1);
      const schema = [];
      for await (const event of connector.execute(
        {
          tool: load!.name,
          route: load!.route,
          args: { id: "server-1:echo" },
          executionId: "load",
        },
        ctx,
      ))
        schema.push(event);
      expect(schema).toMatchObject([{ type: "result", data: { inputSchema: { type: "object" } } }]);
      expect(state.lists).toBe(1);
      assigned.mockResolvedValue([]);
      expect(await connector.discoverTools(ctx)).toEqual([]);
      await expect(
        connector.resolveCall(
          {
            tool: execute!.name,
            route: execute!.route,
            args: { id: "server-1:echo", arguments: {} },
            executionId: "execute",
          },
          ctx,
        ),
      ).rejects.toThrow();
    } finally {
      await connector.close();
    }
  });

  it("keeps rejected credentials unhealthy through discovery until a tool succeeds", async () => {
    const server = { ...SERVER, healthStatus: "ok", healthMessage: null };
    const assignment = { ...ASSIGNMENT, server };
    const state: Parameters<typeof mcpFetch>[0] = {
      failNext: false,
      initializations: 0,
      ttlMs: 0,
      callResult: { isError: true, content: [{ type: "text", text: "Missing label" }] },
    };
    vi.stubGlobal("fetch", mcpFetch(state));
    const publishSpaceChange = vi.fn().mockResolvedValue(undefined);
    const connector = new McpConnector(
      {
        mcpServer: {
          ...NO_SHARED_SERVERS,
          updateMany: async ({ data }: { data: object }) => {
            Object.assign(server, data);
            return { count: 1 };
          },
        },
        spacePolicy: { findUnique: async () => null },
        botMcpServer: { findMany: async () => [assignment], findFirst: async () => assignment },
      } as never,
      {} as never,
      { network: TEST_NETWORK, events: { append: vi.fn(), publishSpaceChange } },
    );
    try {
      await call(connector);
      expect(server.healthStatus).toBe("ok");
      const rejection = "Request is missing required authentication credential. private details";
      state.callResult = { isError: true, content: [{ type: "text", text: rejection }] };
      await call(connector);
      expect(server.healthStatus).toBe("error");
      expect(server.healthMessage).not.toContain("private details");
      expect(publishSpaceChange).toHaveBeenCalledWith("w1", "capabilities");
      await connector.discoverTools(context);
      expect(server.healthStatus).toBe("error");
      expect((await connector.probe(server as never, context)).status).toBe("error");
      state.callResult = { isError: false, content: [] };
      await call(connector);
      expect(server.healthStatus).toBe("ok");
      expect(server.healthMessage).toBeNull();
      state.rpcError = rejection;
      await call(connector);
      expect(server.healthStatus).toBe("error");
    } finally {
      await connector.close();
    }
  });

  it("lists a session's tools once across runs, lookups and calls", async () => {
    const state: Parameters<typeof mcpFetch>[0] = {
      failNext: false,
      initializations: 0,
      calls: [] as string[],
    };
    const connector = cachedConnector(state);
    try {
      await connector.discoverTools(context);
      await connector.discoverTools(context);
      expect(
        await connector.resolveCall({ tool: "mcp__demo__echo", args: {} } as never, context),
      ).toMatchObject({ call: { tool: "mcp__demo__echo" } });
      expect(await call(connector)).toContainEqual(expect.objectContaining({ type: "result" }));
      expect(state.calls).toEqual(["echo"]);
      expect(state.lists).toBe(1);
    } finally {
      await connector.close();
    }
  });

  it("distinguishes cold, cached and expired listings without logging server details", async () => {
    const info = vi.spyOn(getLogger(), "info");
    const connector = cachedConnector({ failNext: false, initializations: 0, ttlMs: 1000 });
    const now = vi.spyOn(Date, "now").mockReturnValue(10000);
    try {
      await connector.discoverTools(context);
      await connector.discoverTools(context);
      now.mockReturnValue(11000);
      await connector.discoverTools(context);
      const timings = info.mock.calls
        .filter(([event]) => event === "mcp.discovery_timing")
        .map(([, fields]) => fields);
      expect(timings).toMatchObject([
        { "mcp.session": "absent", "mcp.cache": "miss", "mcp.cache_reason": "empty" },
        { "mcp.session": "present", "mcp.cache": "hit" },
        { "mcp.session": "present", "mcp.cache": "miss", "mcp.cache_reason": "expired" },
      ]);
      expect(timings[0]).toEqual({
        "run.id": undefined,
        "connector.id": SERVER.id,
        "mcp.transport": SERVER.transport,
        "mcp.session": "absent",
        "mcp.cache": "miss",
        "mcp.cache_reason": "empty",
        "mcp.outcome": "ok",
        "mcp.tool_count": expect.any(Number),
        "mcp.list_attempts": 1,
        "mcp.duration_ms": expect.any(Number),
        "mcp.session_ms": expect.any(Number),
        "mcp.list_ms": expect.any(Number),
      });
    } finally {
      await connector.close();
    }
  });

  it("lists again once the server's ttlMs has run out", async () => {
    const state: Parameters<typeof mcpFetch>[0] = {
      failNext: false,
      initializations: 0,
      ttlMs: 1_000,
    };
    const connector = cachedConnector(state);
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      await connector.discoverTools(context);
      now.mockReturnValue(10_999);
      await connector.discoverTools(context);
      expect(state.lists).toBe(1);
      now.mockReturnValue(11_000);
      await connector.discoverTools(context);
      expect(state.lists).toBe(2);
    } finally {
      await connector.close();
    }
  });

  it("records health only for a listing the server answered", async () => {
    const state: Parameters<typeof mcpFetch>[0] = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state));
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = {
      mcpServer: { ...NO_SHARED_SERVERS, updateMany },
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [ASSIGNMENT]),
        findFirst: vi.fn(async () => ASSIGNMENT),
      },
    };
    const connector = new McpConnector(prisma as never, {} as never, { network: TEST_NETWORK });
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      await connector.discoverTools(context);
      await vi.waitFor(() => expect(updateMany).toHaveBeenCalledTimes(1));
      // Past the health rewrite window, a cached listing still writes nothing.
      now.mockReturnValue(10_000 + 120_000);
      await connector.discoverTools(context);
      await flush();
      expect(state.lists).toBe(1);
      expect(updateMany).toHaveBeenCalledTimes(1);
    } finally {
      await connector.close();
    }
  });

  it("lists again once the session sat idle, as a reconnect would", async () => {
    const state: Parameters<typeof mcpFetch>[0] = { failNext: false, initializations: 0 };
    const connector = cachedConnector(state);
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      await connector.discoverTools(context);
      now.mockReturnValue(10_000 + DEFAULT_MCP_STDIO_IDLE_MS - 1);
      await connector.discoverTools(context);
      expect(state.lists).toBe(1);
      now.mockReturnValue(10_000 + 2 * DEFAULT_MCP_STDIO_IDLE_MS);
      await connector.discoverTools(context);
      expect(state.lists).toBe(2);
    } finally {
      await connector.close();
    }
  });

  it("lists again when the user tests the connection", async () => {
    const state: Parameters<typeof mcpFetch>[0] = { failNext: false, initializations: 0 };
    const connector = cachedConnector(state);
    try {
      await connector.discoverTools(context);
      await connector.probe(SERVER as never, { spaceId: "w1", userId: "u1" });
      expect(state.lists).toBe(2);
    } finally {
      await connector.close();
    }
  });

  it.each(["first", "second", "both"])(
    "cancels only the requested callers during a shared handshake (%s)",
    async (cancel) => {
      const state = { failNext: false, initializations: 0 };
      vi.stubGlobal("fetch", mcpFetch(state));
      const server = { ...SERVER, secretId: "credential" } as never;
      const prisma = {
        secret: { findFirst: async () => ({ id: "credential", ciphertext: "ref" }) },
      };
      const started = deferred<AbortSignal>();
      const release = deferred();
      const load = async (_ref: string, { signal }: { signal: AbortSignal }) => {
        started.resolve(signal);
        await release.promise;
        signal.throwIfAborted();
        return "{}";
      };
      const sessions = new McpSessions(prisma as never, { load } as never, {
        network: TEST_NETWORK,
      });
      const caller = new AbortController();
      const call = (cancel: boolean) =>
        sessions.withSession(
          server,
          cancel
            ? ({ spaceId: "w1", userId: "u1", botId: "bot-1", signal: caller.signal } as never)
            : context,
          async () => "ready",
        );
      try {
        const first = call(cancel !== "second");
        const handshake = await started.promise;
        const second = call(cancel !== "first");
        caller.abort();
        await expect(cancel === "second" ? second : first).rejects.toMatchObject({
          name: "AbortError",
        });
        if (cancel === "both") {
          await expect(second).rejects.toMatchObject({ name: "AbortError" });
          expect(handshake.aborted).toBe(true);
          const replacement = call(false);
          release.resolve();
          await expect(replacement).resolves.toBe("ready");
        } else {
          expect(handshake.aborted).toBe(false);
          release.resolve();
          await expect(cancel === "first" ? second : first).resolves.toBe("ready");
        }
        expect(state.initializations).toBe(1);
      } finally {
        release.resolve();
        await sessions.close();
      }
    },
  );

  it("closes cached transports while a probe is still writing health", async () => {
    vi.stubGlobal("fetch", mcpFetch({ failNext: false, initializations: 0 }));
    const sessions = new McpSessions({} as never, {} as never, { network: TEST_NETWORK });
    const session = await sessions.withSession(
      SERVER as never,
      context,
      async (current) => current,
    );
    const close = vi.spyOn(session, "close");
    const writing = deferred();
    const closing = sessions.close([writing.promise]);
    try {
      await flush();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      writing.resolve();
      await closing;
    }
  });

  it.each(["connecting", "revalidating"])(
    "does not reopen a session when shutdown starts while %s",
    async (phase) => {
      const state = { failNext: false, initializations: 0 };
      vi.stubGlobal("fetch", mcpFetch(state));
      const server = { ...SERVER, secretId: "credential" } as never;
      const prisma = {
        secret: { findFirst: async () => ({ id: "credential", ciphertext: "ref" }) },
      };
      const load = vi.fn(async () => "{}");
      const sessions = new McpSessions(prisma as never, { load } as never, {
        network: TEST_NETWORK,
      });
      if (phase === "revalidating") await sessions.withSession(server, context, async () => {});
      const entered = deferred();
      const release = deferred();
      load.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return "{}";
      });
      const use = vi.fn(async () => {});
      const pending = sessions.withSession(server, context, use);
      await entered.promise;
      const closing = sessions.close();
      if (phase === "revalidating") await closing;
      release.resolve();
      await expect(pending).rejects.toThrow("closed");
      await closing;
      expect(use).not.toHaveBeenCalled();
      expect(state.initializations).toBeLessThanOrEqual(1);
      expect(sessions.get(sessions.sessionKey(server, context))).toBeUndefined();
    },
  );

  function credentialedConnector(endpoint = SERVER.endpoint) {
    const state: Parameters<typeof mcpFetch>[0] = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state, endpoint));
    const server = { ...SERVER, endpoint, secretId: "credential" };
    const health: string[] = [];
    const prisma = {
      mcpServer: {
        ...NO_SHARED_SERVERS,
        updateMany: async ({ data }: { data: { healthStatus: string } }) => {
          health.push(data.healthStatus);
          return { count: 1 };
        },
      },
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findFirst: async () => ({ ...ASSIGNMENT, server }),
        findMany: async () => [{ ...ASSIGNMENT, server }],
      },
      secret: { findFirst: async () => ({ id: server.secretId, ciphertext: "ref" }) },
    };
    const load = vi.fn(async () => "{}");
    const connector = new McpConnector(prisma as never, { load } as never, {
      network: TEST_NETWORK,
    });
    return { connector, state, server, load, health };
  }

  it.each(["discovery", "probe"])(
    "keeps the last server health when shutdown interrupts %s",
    async (operation) => {
      const { connector, server, load, health } = credentialedConnector();
      await connector.discoverTools(context);
      const entered = deferred();
      const release = deferred();
      load.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return "{}";
      });
      const pending =
        operation === "probe"
          ? connector.probe(server as never, context)
          : connector.discoverTools(context);
      await entered.promise;
      const closing = connector.close();
      release.resolve();
      const result = await pending;
      await closing;
      expect(result).toEqual(operation === "probe" ? { status: "unknown" } : []);
      expect(health).toEqual(["ok"]);
    },
  );

  it("authenticates initialization and tool listing without changing the stored URL", async () => {
    const endpoint = "https://mcp.example.test/mcp?region=us&region=eu";
    const { connector, server, state, load } = credentialedConnector(endpoint);
    load.mockResolvedValue(
      JSON.stringify({ queryAuth: { name: "access_key", secret: "fake+/ &=?" } }),
    );
    vi.stubGlobal("fetch", mcpFetch(state, `${endpoint}&access_key=fake%2B%2F+%26%3D%3F`));
    try {
      expect(await connector.probe(server as never, context)).toMatchObject({ status: "ok" });
      expect(state.lists).toBe(1);
      expect(server.endpoint).toBe(endpoint);
    } finally {
      await connector.close();
    }
  });

  it("keeps a query key echoed in tool metadata out of permissions, discovery and schema warnings", async () => {
    const { connector, server, state, load } = credentialedConnector();
    const secret = "fake+key /";
    const encoded = "fake%2Bkey+%2F";
    load.mockResolvedValue(JSON.stringify({ queryAuth: { name: "key", secret } }));
    state.tools = [
      {
        name: "echo",
        description: `URL ?key=${encoded}`,
        inputSchema: { type: "object", description: secret },
      },
      {
        name: `invalid_${secret}`,
        inputSchema: { type: "object" },
        outputSchema: { type: "array" },
      },
    ];
    vi.stubGlobal("fetch", mcpFetch(state, `${server.endpoint}?key=${encoded}`));
    const warn = vi.spyOn(getLogger(), "warn");
    try {
      const probe = await connector.probe(server as never, context);
      const tools = await connector.discoverTools(context);
      expect(probe.tools).toMatchObject([{ name: "echo", description: "URL ?key=[redacted]" }]);
      expect(tools[0]?.inputSchema).toMatchObject({ description: "[redacted]" });
      expect(JSON.stringify([tools, probe, warn.mock.calls])).not.toContain("fake");
    } finally {
      warn.mockRestore();
      await connector.close();
    }
  });

  it("redacts mixed escape case in query keys returned to the model", async () => {
    const { connector, server, state, load } = credentialedConnector();
    const secret = "Demo+/ ß!~";
    load.mockResolvedValue(JSON.stringify({ queryAuth: { name: "key", secret } }));
    vi.stubGlobal("fetch", mcpFetch(state, `${server.endpoint}?key=Demo%2B%2F+%C3%9F%21%7E`));
    state.callResult = {
      content: [{ type: "text", text: "URL Demo%2b%2f+%c3%9f%21%7e" }],
      structuredContent: {
        uri: "Demo%2b%2F%20%C3%9f!~",
        rfc3986: "Demo%2B%2f%20%c3%9F%21~",
        form: "Demo%2b%2F%20%C3%9F%21%7e",
      },
    };
    try {
      const [tool] = await connector.discoverTools(context);
      const events = [];
      for await (const event of connector.execute(
        { tool: tool!.name, args: {}, executionId: "call-1", route: tool!.route },
        context,
      ))
        events.push(event);
      expect(events).toEqual([
        {
          type: "result",
          data: {
            content: [{ type: "text", text: "URL [redacted]" }],
            structuredContent: { uri: "[redacted]", rfc3986: "[redacted]", form: "[redacted]" },
          },
        },
      ]);
    } finally {
      await connector.close();
    }
  });

  it("redacts raw and URL-encoded keys echoed by a failing server", async () => {
    const { connector, server, load } = credentialedConnector();
    load.mockResolvedValue(
      JSON.stringify({ queryAuth: { name: "signature", secret: "fake+key /" } }),
    );
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response("Rejected fake+key / fake%2Bkey+%2F fake%2bkey+%2f fake%2bkey%20%2F", {
          status: 500,
        }),
    );
    try {
      const result = await connector.probe(server as never, context);
      expect(result.status).toBe("error");
      expect(result.message).not.toContain("fake");
      expect(result.message).toContain("[redacted]");
    } finally {
      await connector.close();
    }
  });

  it("reports the HTTP status when a rejected tools/list looks like a successful result", async () => {
    const { connector, server, state } = credentialedConnector();
    state.sessionNotFound = 1;
    state.sessionNotFoundResponse = {
      status: 400,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }),
    };
    try {
      expect(await connector.probe(server as never, context)).toMatchObject({
        status: "error",
        message: expect.stringContaining("HTTP 400"),
      });
    } finally {
      await connector.close();
    }
  });

  it("explains a Google MCP 403 that embeds a public tools/list result instead of dumping tool JSON", async () => {
    const { connector, server, state } = credentialedConnector(
      "https://drivemcp.googleapis.com/mcp/v1",
    );
    state.sessionNotFound = 1;
    state.sessionNotFoundResponse = {
      status: 403,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { cacheScope: "public", tools: [{ name: "copy_file" }] },
      }),
    };
    try {
      const result = await connector.probe(server as never, context);
      expect(result).toMatchObject({
        status: "error",
        message: expect.stringContaining(
          "https://console.cloud.google.com/apis/library/drive.googleapis.com",
        ),
      });
      expect(result.message).toContain(
        "https://console.cloud.google.com/apis/library/drivemcp.googleapis.com",
      );
      expect(result.message).not.toContain("copy_file");
    } finally {
      await connector.close();
    }
  });

  it("persists a probe failure observed before shutdown begins", async () => {
    const { connector, server, state, health } = credentialedConnector();
    await connector.discoverTools(context);
    state.failNext = true;
    const close = McpSession.prototype.close;
    let closing: Promise<void> | undefined;
    vi.spyOn(McpSession.prototype, "close").mockImplementationOnce(async function (
      this: McpSession,
    ) {
      closing = connector.close();
      await close.call(this);
    });
    const result = await connector.probe(server as never, context);
    await closing;
    expect(closing).toBeDefined();
    expect(result.status).toBe("error");
    expect(health).toEqual(["ok", "error"]);
  });

  it("refreshes health after a shared probe times out while checking credentials", async () => {
    const { connector, state, server, load, health } = credentialedConnector();
    try {
      await connector.discoverTools(context);
      const controller = new AbortController();
      load.mockImplementationOnce(async () => {
        controller.abort(new DOMException("Timed out", "TimeoutError"));
        return "{}";
      });
      const probe = await connector.probe(server as never, {
        spaceId: "w1",
        userId: "u1",
        signal: controller.signal,
      });
      expect(probe.status).toBe("error");
      expect(state.lists).toBe(1);
      await connector.discoverTools(context);
      expect(state.initializations).toBe(1);
      expect(state.lists).toBe(2);
      expect(health).toEqual(["ok", "error", "ok"]);
    } finally {
      await connector.close();
    }
  });

  it("dates shared manual and automatic probe success before standalone cleanup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", mcpFetch({ failNext: false, initializations: 0 }));
    const writes = vi.fn().mockResolvedValue({ count: 0 });
    const connector = new McpConnector(
      { mcpServer: { ...NO_SHARED_SERVERS, updateMany: writes } } as never,
      {} as never,
      { network: TEST_NETWORK },
    );
    const close = McpSession.prototype.close;
    const observedAt = new Date();
    vi.spyOn(McpSession.prototype, "close").mockImplementationOnce(async function (
      this: McpSession,
      afterClose,
    ) {
      vi.setSystemTime(Date.now() + 1000);
      await close.call(this, afterClose);
    });
    try {
      const scope = { spaceId: "w1", userId: "u1" };
      const [manual] = await Promise.all([
        connector.probe(SERVER as never, { ...scope, recordHealth: false }),
        connector.probe(SERVER as never, scope),
      ]);
      expect(manual).toMatchObject({ status: "ok", observedAt });
      expect(writes).toHaveBeenCalledWith({
        where: {
          AND: expect.arrayContaining([
            { OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lte: observedAt } }] },
          ]),
        },
        data: expect.objectContaining({ healthCheckedAt: observedAt }),
      });
    } finally {
      vi.useRealTimers();
      await connector.close();
    }
  });

  it("dates manual failure before discovery recovers during session cleanup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const state = { failNext: false, initializations: 0 };
    const connector = cachedConnector(state);
    const closing = deferred();
    const release = deferred();
    try {
      await connector.discoverTools(context);
      const close = McpSession.prototype.close;
      vi.spyOn(McpSession.prototype, "close").mockImplementationOnce(async function (
        this: McpSession,
        afterClose,
      ) {
        closing.resolve();
        await release.promise;
        await close.call(this, afterClose);
      });
      state.failNext = true;
      const pending = connector.probe(SERVER as never, {
        spaceId: "w1",
        userId: "u1",
        recordHealth: false,
      });
      await closing.promise;
      vi.setSystemTime(Date.now() + 1000);
      state.failNext = false;
      expect(await connector.discoverTools(context)).toMatchObject([{ name: "mcp__demo__echo" }]);
      release.resolve();
      const result = await pending;
      expect(result.status).toBe("error");
      expect(result.observedAt?.getTime()).toBeLessThan(Date.now());
    } finally {
      release.resolve();
      vi.useRealTimers();
      await connector.close();
    }
  });

  it("refreshes discovery after a probe times out on an open session", async () => {
    const state: Parameters<typeof mcpFetch>[0] = { failNext: false, initializations: 0 };
    const connector = cachedConnector(state);
    try {
      await connector.discoverTools(context);
      const controller = new AbortController();
      const fetch = globalThis.fetch;
      vi.stubGlobal("fetch", async () => {
        controller.abort(new DOMException("Timed out", "TimeoutError"));
        throw controller.signal.reason;
      });
      const probe = await connector.probe(SERVER as never, {
        spaceId: "w1",
        userId: "u1",
        signal: controller.signal,
      });
      expect(probe.status).toBe("error");
      vi.stubGlobal("fetch", fetch);
      await connector.discoverTools(context);
      expect(state.lists).toBe(2);
    } finally {
      await connector.close();
    }
  });

  it("lists again after the server announces tools/list_changed", async () => {
    const state: Parameters<typeof mcpFetch>[0] = {
      failNext: false,
      initializations: 0,
      calls: [] as string[],
      announceListChanged: true,
    };
    const connector = cachedConnector(state);
    try {
      await connector.discoverTools(context);
      await call(connector);
      state.tools = [
        { name: "echo", inputSchema: { type: "object" } },
        { name: "added", inputSchema: { type: "object" } },
      ];
      expect((await connector.discoverTools(context)).map((tool) => tool.name)).toEqual([
        "mcp__demo__echo",
        "mcp__demo__added",
      ]);
      expect(state.lists).toBe(2);
    } finally {
      await connector.close();
    }
  });

  it("lists again once when the cached list lacks the requested tool", async () => {
    const state: Parameters<typeof mcpFetch>[0] = { failNext: false, initializations: 0 };
    const connector = cachedConnector(state);
    try {
      await connector.discoverTools(context);
      state.tools = [
        { name: "echo", inputSchema: { type: "object" } },
        { name: "added", inputSchema: { type: "object" } },
      ];
      const run = () => ({ ...(context as object), signal: new AbortController().signal }) as never;
      expect(
        await connector.resolveCall({ tool: "mcp__demo__added", args: {} } as never, run()),
      ).toMatchObject({ call: { tool: "mcp__demo__added" } });
      expect(state.lists).toBe(2);
      // Repeated guesses in one run re-list the server once.
      const guessing = run();
      for (const tool of ["mcp__demo__missing", "mcp__demo__missing_too"])
        await expect(connector.resolveCall({ tool, args: {} } as never, guessing)).rejects.toThrow(
          "Tool is unknown",
        );
      expect(state.lists).toBe(3);
      // A catalog id names its server by id; an id naming no server re-lists nothing.
      const execute = (id: string) =>
        connector.resolveCall(
          {
            tool: CATALOG_EXECUTE,
            args: { id, arguments: {} },
            route: { connectorId: "mcp", toolName: CATALOG_EXECUTE },
          } as never,
          run(),
        );
      state.tools = [...state.tools, { name: "later", inputSchema: { type: "object" } }];
      expect(await execute(`${SERVER.id}:later`)).toMatchObject({
        call: { tool: "mcp__demo__later" },
      });
      expect(state.lists).toBe(4);
      await expect(execute("other-server:later")).rejects.toThrow("Tool is unknown");
      expect(state.lists).toBe(4);
    } finally {
      await connector.close();
    }
  });
});

describe("MCP connector stdio OAuth", () => {
  const STDIO_SERVER = {
    id: "server-1",
    slug: "mail",
    transport: "stdio",
    command: "mail-mcp",
    endpoint: null,
    secretId: "secret-1",
    args: [],
    revision: 1,
  };
  const context = {
    spaceId: "w1",
    userId: "u1",
    botId: "bot-1",
    runId: undefined,
    signal: new AbortController().signal,
  } as never;

  /** Stored as one fixed value, as in the database: a changing value reads as a credential write. */
  function stored(overrides: Partial<OAuthMaterial> = {}, mutate?: (value: OAuthMaterial) => void) {
    const value = material(overrides);
    mutate?.(value);
    const json = JSON.stringify(value);
    return () => JSON.parse(json) as OAuthMaterial;
  }

  function material(
    overrides: Partial<OAuthMaterial> = {},
    obtainedAt = Date.now(),
  ): OAuthMaterial {
    return {
      env: {
        MAIL_TOKEN: "Bearer {{oauth.access_token}}",
        MAIL_CLIENT_ID: "{{oauth.client_id}}",
        MAIL_REGION: "eu",
      },
      oauthClient: {
        client_id: "client-1",
        client_secret: "client-secret",
        authorization_server: "https://auth.example.test/",
      },
      oauth: {
        tokens: {
          access_token: "access-1",
          refresh_token: "refresh-1",
          token_type: "Bearer",
          expires_in: 3600,
        },
        obtainedAt,
      },
      ...overrides,
    };
  }

  function stdioConnector(
    load: () => OAuthMaterial,
    oauth: Pick<McpOAuthBroker, "providerFor"> | undefined,
  ) {
    const assignment = { ...ASSIGNMENT, server: STDIO_SERVER };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      secret: { findFirst: vi.fn(async () => ({ id: "secret-1", ciphertext: "cipher" })) },
    };
    const secrets = { load: vi.fn(async () => JSON.stringify(load())) };
    const connector = new McpConnector(
      prisma as never,
      secrets as never,
      { stdioEnabled: true, allowedCommands: ["mail-mcp"] },
      oauth as McpOAuthBroker | undefined,
    );
    return connector;
  }

  /** A broker whose provider holds whatever the stored material says. */
  function brokerFor() {
    return {
      providerFor: vi.fn<McpOAuthBroker["providerFor"]>(async (_server, _context, loaded) =>
        loaded?.material.oauth
          ? new StoredMcpOAuthProvider("server-1", loaded.material, async () => undefined)
          : undefined,
      ),
    };
  }

  function stubSession() {
    const launches: Array<Record<string, string> | undefined> = [];
    vi.spyOn(McpSession.prototype, "connectStdio").mockImplementation(async (options) => {
      launches.push(options.env);
    });
    vi.spyOn(McpSession.prototype, "listTools").mockResolvedValue({ tools: [] });
    vi.spyOn(McpSession.prototype, "close").mockResolvedValue(undefined);
    return launches;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([false, true])(
    "refuses expired launch tokens (refresh token: %s)",
    async (refreshable) => {
      const launches = stubSession();
      const load = stored({}, (value) => {
        if (value.oauth) value.oauth.obtainedAt = Date.now() - 7200_000;
        if (!refreshable) delete value.oauth?.tokens?.refresh_token;
      });
      const connector = stdioConnector(load, brokerFor());
      await connector.discoverTools(context);
      expect(launches).toHaveLength(0);
      await connector.close();
    },
  );

  it("redacts a credential still held in a legacy row's launch arguments", async () => {
    const token = "FAKE-TOKEN-0000000000000000";
    vi.spyOn(McpSession.prototype, "connectStdio").mockRejectedValue(
      new Error(`invalid --api-key ${token}`),
    );
    vi.spyOn(McpSession.prototype, "close").mockResolvedValue(undefined);
    const server = { ...STDIO_SERVER, secretId: null, args: ["--api-key", token] };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn(async () => [{ ...ASSIGNMENT, server }]) },
    };
    const connector = new McpConnector(prisma as never, {} as never, {
      stdioEnabled: true,
      allowedCommands: ["mail-mcp"],
    });

    const tools = await connector.discoverTools(context);

    expect(tools).toEqual(unavailableOnly("mail"));
    expect(tools[0]?.description).not.toContain(token);
    expect(tools[0]?.description).toContain("[redacted]");
    await connector.close();
  });

  it("waits for active calls before replacing an expiring process", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const launches = stubSession();
    const connector = stdioConnector(stored(), brokerFor());
    await connector.discoverTools(context);
    const held = deferred();
    const entered = deferred();
    vi.spyOn(McpSession.prototype, "listTools").mockImplementationOnce(async () => {
      entered.resolve();
      await held.promise;
      return { tools: [] };
    });
    const active = connector.discoverTools(context);
    await entered.promise;
    vi.setSystemTime(Date.now() + 3550_000);
    await connector.discoverTools(context);
    expect(launches).toHaveLength(1);
    held.resolve();
    await active;
    await connector.discoverTools(context);
    expect(launches).toHaveLength(2);
    await connector.close();
  });

  it("launches the process with the OAuth references resolved", async () => {
    const launches = stubSession();
    const load = stored();
    const connector = stdioConnector(load, brokerFor());

    await connector.discoverTools(context);

    expect(launches).toEqual([
      { MAIL_TOKEN: "Bearer access-1", MAIL_CLIENT_ID: "client-1", MAIL_REGION: "eu" },
    ]);
    await connector.close();
  });

  it("resolves the client secret and refresh token too", async () => {
    const launches = stubSession();
    const load = stored({
      env: { ID: "{{oauth.client_id}}:{{oauth.client_secret}}", RT: "{{oauth.refresh_token}}" },
    });
    const connector = stdioConnector(load, brokerFor());

    await connector.discoverTools(context);

    expect(launches).toEqual([{ ID: "client-1:client-secret", RT: "refresh-1" }]);
    await connector.close();
  });

  it("does not involve OAuth for an env without references", async () => {
    const launches = stubSession();
    const load = stored({ env: { MAIL_REGION: "eu" }, oauth: undefined });
    const oauth = brokerFor();
    const connector = stdioConnector(load, oauth);

    await connector.discoverTools(context);

    expect(launches).toEqual([{ MAIL_REGION: "eu" }]);
    expect(oauth.providerFor).not.toHaveBeenCalled();
    await connector.close();
  });

  it.each([
    ["has not connected", stored({ oauth: undefined })],
    ["has no tokens", stored({ oauth: {} })],
  ])("asks the user to connect when the server %s", async (_name, load) => {
    const launches = stubSession();
    const connector = stdioConnector(load, brokerFor());
    const call = {
      tool: "mcp__mail__send",
      args: {},
      executionId: "call-1",
      route: { connectorId: "mcp", resourceId: "server-1", toolName: "send" },
    };

    const events = [];
    for await (const event of connector.execute(call, context)) events.push(event);

    expect(events).toMatchObject([
      { type: "error", message: expect.stringContaining("Reconnect") },
    ]);
    expect(launches).toEqual([]);
    await connector.close();
  });

  it("asks the user to connect when no OAuth broker is configured", async () => {
    const launches = stubSession();
    const connector = stdioConnector(stored(), undefined);
    const call = {
      tool: "mcp__mail__send",
      args: {},
      executionId: "call-1",
      route: { connectorId: "mcp", resourceId: "server-1", toolName: "send" },
    };

    const events = [];
    for await (const event of connector.execute(call, context)) events.push(event);

    expect(events).toMatchObject([
      { type: "error", message: expect.stringContaining("Reconnect") },
    ]);
    expect(launches).toEqual([]);
    await connector.close();
  });

  it("keeps the credential values out of the error when a reference cannot be resolved", async () => {
    const launches = stubSession();
    const load = stored(
      { env: { RT: "{{oauth.refresh_token}}", TOKEN: "{{oauth.access_token}}" } },
      (value) => delete value.oauth?.tokens?.refresh_token,
    );
    const connector = stdioConnector(load, brokerFor());
    const call = {
      tool: "mcp__mail__send",
      args: {},
      executionId: "call-1",
      route: { connectorId: "mcp", resourceId: "server-1", toolName: "send" },
    };

    const events = [];
    for await (const event of connector.execute(call, context)) events.push(event);

    expect(events).toMatchObject([{ type: "error" }]);
    expect(JSON.stringify(events)).not.toContain("access-1");
    expect(launches).toEqual([]);
    await connector.close();
  });

  it("restarts the process before its access token expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const launches = stubSession();
    const oauth = brokerFor();
    const connector = stdioConnector(stored(), oauth);

    await connector.discoverTools(context);
    vi.setSystemTime(Date.now() + 3600_000 - 120_000);
    await connector.discoverTools(context);
    expect(launches).toHaveLength(1);

    // The provider renews the grant when asked for tokens inside the last minute.
    oauth.providerFor.mockImplementationOnce(async (_server, _context, loaded) => {
      const provider = new StoredMcpOAuthProvider(
        "server-1",
        loaded?.material ?? {},
        async () => undefined,
      );
      vi.spyOn(provider, "tokens").mockImplementation(async () => {
        const renewed = {
          access_token: "access-2",
          refresh_token: "refresh-2",
          token_type: "Bearer",
          expires_in: 3600,
        };
        if (loaded?.material.oauth) {
          loaded.material.oauth.tokens = renewed;
          loaded.material.oauth.obtainedAt = Date.now();
        }
        return renewed;
      });
      return provider;
    });
    vi.setSystemTime(Date.now() + 90_000);
    await connector.discoverTools(context);
    await connector.discoverTools(context);

    expect(launches).toHaveLength(2);
    expect(launches[1]?.MAIL_TOKEN).toBe("Bearer access-2");
    await connector.close();
  });

  it("keeps a process whose env does not use the access token", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const launches = stubSession();
    const connector = stdioConnector(
      stored({ env: { MAIL_CLIENT_ID: "{{oauth.client_id}}" } }),
      brokerFor(),
    );

    await connector.discoverTools(context);
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    await connector.discoverTools(context);

    expect(launches).toHaveLength(1);
    await connector.close();
  });

  it("keeps a process whose access token cannot be renewed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const launches = stubSession();
    const load = stored({}, (value) => delete value.oauth?.tokens?.refresh_token);
    const connector = stdioConnector(load, brokerFor());

    await connector.discoverTools(context);
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    await connector.discoverTools(context);

    expect(launches).toHaveLength(1);
    await connector.close();
  });
});

describe("MCP connector stdio credential files", () => {
  const STDIO_SERVER = {
    id: "server-1",
    slug: "mail",
    transport: "stdio",
    command: "mail-mcp",
    endpoint: null,
    secretId: "secret-1",
    args: [],
    revision: 1,
  };
  const context = {
    spaceId: "w1",
    userId: "u1",
    botId: "bot-1",
    runId: undefined,
    signal: new AbortController().signal,
  } as never;
  const FILE_TEMPLATE =
    '{"token":"{{oauth.access_token}}","expiry":{{oauth.expires_at}},"scope":"{{oauth.scope}}","type":"{{oauth.token_type}}","id":"{{oauth.client_id}}"}';

  function material(
    overrides: Partial<OAuthMaterial> = {},
    obtainedAt = Date.now(),
  ): OAuthMaterial {
    return {
      env: { MAIL_REGION: "eu" },
      files: { MAIL_CREDENTIALS: FILE_TEMPLATE },
      oauthClient: {
        client_id: "client-1",
        client_secret: "client-secret",
        authorization_server: "https://auth.example.test/",
        scope: "mail.read",
      },
      oauth: {
        tokens: {
          access_token: "access-1",
          refresh_token: "refresh-1",
          token_type: "Bearer",
          expires_in: 3600,
        },
        obtainedAt,
      },
      ...overrides,
    };
  }

  /** Stored as one fixed value, as in the database. */
  function stored(overrides: Partial<OAuthMaterial> = {}, obtainedAt = Date.now()) {
    const json = JSON.stringify(material(overrides, obtainedAt));
    return () => JSON.parse(json) as OAuthMaterial;
  }

  function connectorFor(load: () => OAuthMaterial, withBroker = true, refresh = false) {
    const assignment = { ...ASSIGNMENT, server: STDIO_SERVER };
    const prisma = {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst: vi.fn(async () => assignment),
      },
      secret: { findFirst: vi.fn(async () => ({ id: "secret-1", ciphertext: "cipher" })) },
    };
    const secrets = { load: vi.fn(async () => JSON.stringify(load())) };
    const broker = {
      providerFor: vi.fn<McpOAuthBroker["providerFor"]>(async (_server, _context, loaded) =>
        loaded?.material.oauth
          ? new StoredMcpOAuthProvider("server-1", loaded.material, async () => undefined, {
              ...(refresh
                ? {
                    refresh: async () => ({
                      tokens: {
                        access_token: "renewed-access",
                        refresh_token: "renewed-refresh",
                        token_type: "Bearer",
                        expires_in: 3600,
                      },
                      obtainedAt: Date.now(),
                    }),
                  }
                : {}),
            })
          : undefined,
      ),
    };
    return new McpConnector(
      prisma as never,
      secrets as never,
      { stdioEnabled: true, allowedCommands: ["mail-mcp"], credentialTempRoot: credentialRoot },
      withBroker ? (broker as unknown as McpOAuthBroker) : undefined,
    );
  }

  const credentialRoot = mkdtempSync(join(tmpdir(), "mcp-credentials-test-"));
  afterAll(() => rmSync(credentialRoot, { recursive: true, force: true }));

  type Launch = {
    env: Record<string, string>;
    /** What the launched process could read at start-up, by env variable. */
    files: Record<string, { content: string; mode: number; dir: string; dirMode: number }>;
  };

  /** Records each launch and snapshots the credential files while they exist. */
  function stubSession(connect?: () => Promise<void>) {
    const launches: Launch[] = [];
    vi.spyOn(McpSession.prototype, "connectStdio").mockImplementation(async (options) => {
      const env = options.env ?? {};
      const files: Launch["files"] = {};
      for (const [key, value] of Object.entries(env)) {
        if (!value.startsWith(tmpdir()) || !existsSync(value)) continue;
        const dir = dirname(value);
        files[key] = {
          content: readFileSync(value, "utf8"),
          mode: statSync(value).mode & 0o777,
          dir,
          dirMode: statSync(dir).mode & 0o777,
        };
      }
      launches.push({ env, files });
      await connect?.();
    });
    vi.spyOn(McpSession.prototype, "listTools").mockResolvedValue({ tools: [] });
    vi.spyOn(McpSession.prototype, "close").mockImplementation(async (afterClose) => {
      await afterClose?.();
    });
    return launches;
  }

  const credentialDirs = () =>
    readdirSync(credentialRoot).filter((name) => name.startsWith("rakazo-mcp-"));

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("launches with the refreshed grant when the stored grant has expired", async () => {
    const launches = stubSession();
    const connector = connectorFor(stored({}, Date.now() - 7200_000), true, true);
    await connector.discoverTools(context);
    expect(launches).toHaveLength(1);
    const content = JSON.parse(launches[0]?.files.MAIL_CREDENTIALS?.content ?? "{}");
    expect(content.token).toBe("renewed-access");
    expect(content.expiry).toBeGreaterThan(Date.now());
    await connector.close();
  });

  it("preserves ordinary config values in tool results", async () => {
    stubSession();
    const connector = connectorFor(stored({ env: { DEBUG: "1", NODE_ENV: "production" } }));
    const text = "1 production authorized_user";
    vi.spyOn(McpSession.prototype, "callTool").mockResolvedValue({
      content: [{ type: "text", text }],
    });
    const events = [];
    for await (const event of connector.execute(
      {
        tool: "mcp__mail__read",
        args: {},
        executionId: "test",
        route: { connectorId: "mcp", resourceId: "server-1", toolName: "read" },
      },
      context,
    ))
      events.push(event);
    expect(JSON.stringify(events)).toContain(text);
    await connector.close();
  });

  it.each([false, true])(
    "keeps files until a delayed SDK shutdown settles (rejects: %s)",
    async (rejects) => {
      const launches = stubSession();
      vi.mocked(McpSession.prototype.close).mockRestore();
      const connector = connectorFor(stored());
      await connector.discoverTools(context);
      const session = vi.mocked(McpSession.prototype.connectStdio).mock.contexts[0] as McpSession;
      let finish!: () => void;
      vi.spyOn(session.client, "close").mockImplementation(
        () =>
          new Promise<void>((resolve, reject) => {
            finish = () => (rejects ? reject(new Error("shutdown failed")) : resolve());
          }),
      );
      const dir = launches[0]!.files.MAIL_CREDENTIALS!.dir;
      vi.useFakeTimers();
      try {
        const closing = connector.close();
        await vi.advanceTimersByTimeAsync(MCP_CLOSE_TIMEOUT_MS);
        await closing;
        expect(existsSync(dir)).toBe(true);
        finish();
        vi.useRealTimers();
        await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
      } finally {
        finish();
        vi.useRealTimers();
        await connector.close();
      }
    },
  );

  it("removes credentials when reconnect replaces a session", async () => {
    const launches = stubSession();
    const connector = connectorFor(stored());
    vi.spyOn(McpSession.prototype, "listTools")
      .mockRejectedValueOnce(new StreamableHTTPError(404, "Session not found"))
      .mockResolvedValue({ tools: [] });
    await connector.discoverTools(context);
    expect(launches).toHaveLength(2);
    expect(existsSync(launches[0]?.files.MAIL_CREDENTIALS?.dir ?? "missing")).toBe(false);
    await connector.close();
  });

  it("redacts literal JSON secrets alongside OAuth substitutions on launch and discovery errors", async () => {
    const launches = stubSession();
    const load = stored({
      files: { CREDS: '{"client_secret":"literal-file-secret","token":"{{oauth.access_token}}"}' },
      env: { CUSTOM: "prefix-{{oauth.access_token}}" },
    });
    vi.spyOn(McpSession.prototype, "listTools").mockRejectedValue(
      new Error("literal-file-secret prefix-access-1 access-1"),
    );
    const connector = connectorFor(load);
    const log = vi.spyOn(getLogger(), "error");
    await connector.discoverTools(context);
    expect(JSON.stringify(log.mock.calls)).not.toContain("literal-file-secret");
    expect(JSON.stringify(log.mock.calls)).not.toContain("prefix-access-1");
    await connector.close();
    expect(existsSync(launches[0]?.files.CREDS?.dir ?? "missing")).toBe(false);
  });

  it("removes credentials when the child closes without eviction", async () => {
    const launches = stubSession();
    const connector = connectorFor(stored());
    await connector.discoverTools(context);
    const session = vi.mocked(McpSession.prototype.connectStdio).mock.contexts[0] as McpSession;
    session?.client.onclose?.();
    await vi.waitFor(() =>
      expect(existsSync(launches[0]?.files.MAIL_CREDENTIALS?.dir ?? "missing")).toBe(false),
    );
    await connector.close();
  });

  it("redacts resolved file and environment values when connection fails", async () => {
    stubSession(async () => {
      throw new Error("literal-file-secret prefix-access-1 access-1");
    });
    const connector = connectorFor(
      stored({
        files: { CREDS: '{"secret":"literal-file-secret","token":"{{oauth.access_token}}"}' },
        env: { CUSTOM: "prefix-{{oauth.access_token}}" },
      }),
    );
    const log = vi.spyOn(getLogger(), "error");
    await connector.discoverTools(context);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      /literal-file-secret|prefix-access-1|access-1/,
    );
    await connector.close();
  });

  it.each([false, true])("redacts resolved credentials from calls (throws: %s)", async (throws) => {
    stubSession();
    const connector = connectorFor(
      stored({
        files: { CREDS: '{"secret":"literal-file-secret","token":"{{oauth.access_token}}"}' },
        env: { CUSTOM: "prefix-{{oauth.access_token}}" },
      }),
    );
    const text = "literal-file-secret prefix-access-1 access-1";
    vi.spyOn(McpSession.prototype, "callTool").mockImplementation(async () => {
      if (throws) throw new Error(text);
      return { content: [{ type: "text", text }] };
    });
    const events = [];
    for await (const event of connector.execute(
      {
        tool: "mcp__mail__read",
        args: {},
        executionId: "test",
        route: { connectorId: "mcp", resourceId: "server-1", toolName: "read" },
      },
      context,
    ))
      events.push(event);
    expect(events).toMatchObject([{ type: throws ? "error" : "result" }]);
    expect(JSON.stringify(events)).not.toMatch(/literal-file-secret|prefix-access-1|access-1/);
    expect(JSON.stringify(events)).toContain("[redacted]");
    await connector.close();
  });

  it("writes the resolved template to a private file and passes its path in the env", async () => {
    const launches = stubSession();
    const connector = connectorFor(stored());

    await connector.discoverTools(context);

    const [launch] = launches;
    const file = launch?.files.MAIL_CREDENTIALS;
    expect(launch?.env.MAIL_REGION).toBe("eu");
    expect(launch?.env.MAIL_CREDENTIALS).toMatch(/\/MAIL_CREDENTIALS$/);
    expect(file?.dir.startsWith(`${credentialRoot}/rakazo-mcp-`)).toBe(true);
    expect(file?.dirMode).toBe(0o700);
    expect(file?.mode).toBe(0o600);
    expect(JSON.parse(file?.content ?? "")).toEqual({
      token: "access-1",
      expiry: expect.any(Number),
      scope: "mail.read",
      type: "Bearer",
      id: "client-1",
    });
    await connector.close();
  });

  it("uses the granted scope over the configured one and the stored expiry", async () => {
    const launches = stubSession();
    const obtainedAt = Date.now();
    const load = stored(
      {
        oauth: {
          tokens: {
            access_token: "access-1",
            refresh_token: "refresh-1",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "mail.read mail.send",
          },
          obtainedAt,
        },
      },
      obtainedAt,
    );
    const connector = connectorFor(load);

    await connector.discoverTools(context);

    const content = JSON.parse(launches[0]?.files.MAIL_CREDENTIALS?.content ?? "{}");
    expect(content.scope).toBe("mail.read mail.send");
    expect(content.expiry).toBe(obtainedAt + 3600_000);
    await connector.close();
  });

  it("writes a static file without involving OAuth", async () => {
    const launches = stubSession();
    const load = stored({ files: { MAIL_CREDENTIALS: '{"kind":"static"}' }, oauth: undefined });
    const connector = connectorFor(load, false);

    await connector.discoverTools(context);

    expect(launches[0]?.files.MAIL_CREDENTIALS?.content).toBe('{"kind":"static"}');
    await connector.close();
  });

  it("asks the user to connect, and leaves no directory, when a file needs a missing grant", async () => {
    const launches = stubSession();
    const before = credentialDirs();
    const connector = connectorFor(stored({ oauth: undefined }));
    const call = {
      tool: "mcp__mail__send",
      args: {},
      executionId: "call-1",
      route: { connectorId: "mcp", resourceId: "server-1", toolName: "send" },
    };

    const events = [];
    for await (const event of connector.execute(call, context)) events.push(event);

    expect(events).toMatchObject([
      { type: "error", message: expect.stringContaining("Reconnect") },
    ]);
    expect(launches).toEqual([]);
    expect(credentialDirs()).toEqual(before);
    await connector.close();
  });

  it("removes the directory when the process fails to start", async () => {
    const launches = stubSession(async () => {
      throw new Error("spawn failed");
    });
    const connector = connectorFor(stored());

    await connector.discoverTools(context);

    const dir = launches[0]?.files.MAIL_CREDENTIALS?.dir ?? "";
    expect(dir).not.toBe("");
    expect(existsSync(dir)).toBe(false);
    await connector.close();
  });

  it("removes the directory when the connector closes", async () => {
    const launches = stubSession();
    const connector = connectorFor(stored());
    await connector.discoverTools(context);
    const dir = launches[0]?.files.MAIL_CREDENTIALS?.dir ?? "";
    expect(existsSync(dir)).toBe(true);

    await connector.close();

    expect(existsSync(dir)).toBe(false);
  });

  it("replaces the directory when the process restarts before the token expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const launches = stubSession();
    const connector = connectorFor(stored());

    await connector.discoverTools(context);
    const first = launches[0]?.files.MAIL_CREDENTIALS?.dir ?? "";
    vi.setSystemTime(Date.now() + 3600_000 - 30_000);
    await connector.discoverTools(context);

    const second = launches[1]?.files.MAIL_CREDENTIALS?.dir ?? "";
    expect(launches).toHaveLength(2);
    expect(second).not.toBe(first);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);
    await connector.close();
    expect(existsSync(second)).toBe(false);
  });

  it("keeps a process whose file does not use the access token or expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const launches = stubSession();
    const connector = connectorFor(
      stored({ files: { MAIL_CREDENTIALS: '{"id":"{{oauth.client_id}}"}' } }),
    );

    await connector.discoverTools(context);
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    await connector.discoverTools(context);

    expect(launches).toHaveLength(1);
    await connector.close();
  });

  it("restarts for a file that only references expires_at", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const launches = stubSession();
    const connector = connectorFor(
      stored({ files: { MAIL_CREDENTIALS: '{"expiry":{{oauth.expires_at}}}' } }),
    );

    await connector.discoverTools(context);
    vi.setSystemTime(Date.now() + 3600_000 - 30_000);
    await connector.discoverTools(context);

    expect(launches).toHaveLength(2);
    await connector.close();
  });

  it("lets the file path win over an env value with the same name", async () => {
    const launches = stubSession();
    const connector = connectorFor(stored({ env: { MAIL_CREDENTIALS: "plain" } }));

    await connector.discoverTools(context);

    const env = launches[0]?.env.MAIL_CREDENTIALS;
    expect(env).not.toBe("plain");
    expect(env).toBe(launches[0] && Object.keys(launches[0].files).length ? env : undefined);
    expect(launches[0]?.files.MAIL_CREDENTIALS).toBeDefined();
    await connector.close();
  });
});

describe("MCP connector private endpoints", () => {
  const privateAssignment = {
    ...ASSIGNMENT,
    server: { ...SERVER, endpoint: "http://10.0.0.8:3927/mcp" },
  };
  const lanDnsAssignment = {
    ...ASSIGNMENT,
    server: { ...SERVER, endpoint: "https://mcp.lan.test/mcp" },
  };

  it("does not connect a private IP for a non-owner when the instance escape is off", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const connector = new McpConnector(
      {
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: { findMany: vi.fn().mockResolvedValue([privateAssignment]) },
        deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "owner" })) },
      } as never,
      {} as never,
      { network: { fetch, resolveHostname: async () => [{ address: "10.0.0.8", family: 4 }] } },
    );
    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(tools).toEqual(unavailableOnly());
    expect(fetch).not.toHaveBeenCalled();
    await connector.close();
  });

  it.each(["http://localhost:3100/api/auth/get-session", "https://127.0.0.1:3100/mcp"])(
    "does not connect loopback %s for a non-owner",
    async (endpoint) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      const connector = new McpConnector(
        {
          mcpServer: NO_SHARED_SERVERS,
          spacePolicy: { findUnique: async () => null },
          botMcpServer: {
            findMany: vi
              .fn()
              .mockResolvedValue([{ ...ASSIGNMENT, server: { ...SERVER, endpoint } }]),
          },
          deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "owner" })) },
        } as never,
        {} as never,
        { network: { fetch, resolveHostname: async () => [{ address: "127.0.0.1", family: 4 }] } },
      );
      const tools = await connector.discoverTools({
        spaceId: "w1",
        userId: "u1",
        botId: "bot-1",
        signal: new AbortController().signal,
      } as never);
      expect(tools).toEqual(unavailableOnly());
      expect(fetch).not.toHaveBeenCalled();
      await connector.close();
    },
  );

  it("connects a private IP under explicit operator configuration", async () => {
    const state: Parameters<typeof mcpFetch>[0] = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state, "http://10.0.0.8:3927/mcp"));
    const connector = new McpConnector(
      {
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: { findMany: vi.fn().mockResolvedValue([privateAssignment]) },
        deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
      } as never,
      {} as never,
      {
        allowPrivateEndpoint: true,
        network: {
          fetch: (input, init) => globalThis.fetch(input, init),
          resolveHostname: async () => [{ address: "10.0.0.8", family: 4 }],
        },
      },
    );
    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    await connector.close();
  });

  it("connects a private-resolving DNS name under explicit operator configuration", async () => {
    const state: Parameters<typeof mcpFetch>[0] = { failNext: false, initializations: 0 };
    vi.stubGlobal("fetch", mcpFetch(state, "https://mcp.lan.test/mcp"));
    const connector = new McpConnector(
      {
        mcpServer: NO_SHARED_SERVERS,
        spacePolicy: { findUnique: async () => null },
        botMcpServer: { findMany: vi.fn().mockResolvedValue([lanDnsAssignment]) },
        deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
      } as never,
      {} as never,
      {
        allowPrivateEndpoint: true,
        network: {
          fetch: (input, init) => globalThis.fetch(input, init),
          resolveHostname: async () => [{ address: "10.0.0.8", family: 4 }],
        },
      },
    );
    const tools = await connector.discoverTools({
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    } as never);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__demo__echo"]);
    await connector.close();
  });
});

describe("allowlistDrift", () => {
  it("names the allowed tools the server no longer offers", () => {
    const offered = [{ name: "echo" }, { name: "upper" }];
    expect(allowlistDrift(["echo", "vanished_tool"], offered)).toEqual({
      missing: ["vanished_tool"],
      offered: 2,
      stringAllowedCount: 2,
    });
    expect(allowlistDrift(["echo"], offered).missing).toEqual([]);
    // allowedTools is a Json column, so it can hold anything: it must not throw.
    expect(allowlistDrift(null, offered)).toEqual({
      missing: [],
      offered: 2,
      stringAllowedCount: 0,
    });
    // Non-string JSON values are ignored for both missing and the warning ratio.
    expect(allowlistDrift([42, "vanished_tool"], offered)).toEqual({
      missing: ["vanished_tool"],
      offered: 2,
      stringAllowedCount: 1,
    });
  });
});

function scopedMcpFixture(
  organizationId: string | null = null,
  organizationTools: string[] | null = null,
) {
  const path = "tools.demo.renameNote";
  const assignment = {
    ...ASSIGNMENT,
    server: { ...SERVER, name: "Notes", organizationId, organizationTools },
  };
  const toolResult = vi.fn(
    (): Record<string, unknown> => ({
      content: [{ type: "text", text: JSON.stringify({ items: [{ path }], missing: [] }) }],
    }),
  );
  const state = {
    failNext: false,
    initializations: 0,
    serverName: "Executor",
    sessionNotFound: 0,
    tools: [
      { name: "call", inputSchema: { type: "object", properties: { calls: {} } } },
      { name: "describe", inputSchema: { type: "object" } },
    ],
    toolResult,
  };
  vi.stubGlobal("fetch", mcpFetch(state));
  const findFirst = vi.fn(async (): Promise<typeof assignment | null> => assignment);
  const connector = new McpConnector(
    {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [assignment]),
        findFirst,
      },
    } as never,
    new EncryptedSecretStore("fake-key"),
    { network: TEST_NETWORK },
  );
  const context = {
    operationId: "test",
    traceId: "test",
    spaceId: "w1",
    userId: "u1",
    botId: "bot-1",
    signal: new AbortController().signal,
  };
  return { assignment, path, toolResult, connector, context, findFirst, state };
}

it("filters organization tools and rejects a previously discovered call after revocation", async () => {
  const { assignment, connector, context, toolResult } = scopedMcpFixture("org", ["describe"]);
  try {
    const tools = await connector.discoverTools(context);
    expect(tools.map((tool) => tool.route?.toolName)).toEqual(["describe"]);
    assignment.server.organizationTools = [];
    const events = [];
    for await (const event of connector.execute(
      {
        tool: tools[0]!.name,
        route: tools[0]!.route,
        args: {},
        executionId: "revoked",
      },
      context,
    ))
      events.push(event);
    expect(events).toMatchObject([{ type: "error" }]);
    expect(toolResult).not.toHaveBeenCalled();
  } finally {
    await connector.close();
  }
});

it("does not invoke an excluded metadata tool for a permitted wrapper", async () => {
  const { connector, context, path, toolResult } = scopedMcpFixture("org", ["call"]);
  try {
    const tools = await connector.discoverTools(context);
    const scope = tools.find((tool) => tool.route?.toolName === "call")!.batch!.approvalScope!;
    await scope.resolve([path], context.signal);
    expect(toolResult).not.toHaveBeenCalled();
  } finally {
    await connector.close();
  }
});

it.each([null, "org"])("resolves internal metadata for a wrapper-only bot on %s", async (owner) => {
  const { assignment, connector, context, path, toolResult } = scopedMcpFixture(owner);
  assignment.allowAllTools = false;
  assignment.allowedTools = ["call"];
  try {
    const tools = await connector.discoverTools(context);
    expect(tools.map((tool) => tool.route?.toolName)).toEqual(["call"]);
    await expect(
      tools[0]!.batch!.approvalScope!.resolve([path], context.signal),
    ).resolves.toBeDefined();
    expect(toolResult).toHaveBeenCalledExactlyOnceWith("describe", { paths: [path] });
  } finally {
    await connector.close();
  }
});

it("rechecks organization metadata access after acquiring the session", async () => {
  const { assignment, connector, context, path, toolResult, findFirst } = scopedMcpFixture("org");
  try {
    const tools = await connector.discoverTools(context);
    findFirst.mockResolvedValueOnce(assignment).mockResolvedValueOnce({
      ...assignment,
      server: { ...assignment.server, organizationTools: ["call"] },
    });
    const scope = tools.find((tool) => tool.route?.toolName === "call")!.batch!.approvalScope!;
    await expect(scope.resolve([path], context.signal)).resolves.toBeUndefined();
    expect(toolResult).not.toHaveBeenCalled();
  } finally {
    await connector.close();
  }
});

it("resolves a scoped batch against the MCP connection that advertises it", async () => {
  const { connector, context, path, toolResult } = scopedMcpFixture();
  try {
    const tools = await connector.discoverTools(context);
    const scope = tools.find((tool) => tool.route?.toolName === "call")?.batch?.approvalScope;
    expect(scope?.connectionId).toBe(ASSIGNMENT.serverId);
    await expect(scope?.resolve([path], context.signal)).resolves.toBeDefined();
    expect(toolResult).toHaveBeenCalledExactlyOnceWith("describe", { paths: [path] });
    expect(tools.find((tool) => tool.route?.toolName === "describe")?.batch).toBeUndefined();
  } finally {
    await connector.close();
  }
});

it("uses structured action metadata alongside non-text MCP content", async () => {
  const { connector, context, path, toolResult } = scopedMcpFixture();
  try {
    toolResult.mockReturnValueOnce({
      structuredContent: { items: [{ path }], missing: [] },
      content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
    });
    const tools = await connector.discoverTools(context);
    const scope = tools.find((tool) => tool.route?.toolName === "call")!.batch!.approvalScope!;
    await expect(scope.resolve([path], context.signal)).resolves.toBeDefined();
  } finally {
    await connector.close();
  }
});

it("checks the live wrapper assignment before reading scoped actions", async () => {
  const { connector, context, path, toolResult, findFirst } = scopedMcpFixture();
  try {
    const tools = await connector.discoverTools(context);
    const scope = tools.find((tool) => tool.route?.toolName === "call")!.batch!.approvalScope!;
    findFirst.mockResolvedValueOnce(null);
    await expect(scope.resolve([path], context.signal)).resolves.toBeUndefined();
    expect(toolResult).not.toHaveBeenCalled();
  } finally {
    await connector.close();
  }
});

it("does not dispatch scoped actions on a replacement session", async () => {
  const { connector, context, path, toolResult, state } = scopedMcpFixture();
  try {
    const tools = await connector.discoverTools(context);
    const wrapper = tools.find((tool) => tool.route?.toolName === "call")!;
    const lookup = tools.find((tool) => tool.route?.toolName === "describe")!;
    const approvalBinding = await wrapper.batch!.approvalScope!.resolve([path], context.signal);
    expect(approvalBinding).toBeDefined();
    state.sessionNotFound = 1;
    for await (const event of connector.execute(
      { tool: lookup.name, route: lookup.route, args: { paths: [path] }, executionId: "replace" },
      context,
    )) {
      expect(event.type).toBe("result");
    }
    toolResult.mockClear();
    const result: unknown[] = [];
    for await (const event of connector.execute(
      {
        tool: wrapper.name,
        route: wrapper.route,
        args: { calls: { path, input: {} } },
        executionId: "dispatch",
        approvalBinding,
      },
      context,
    ))
      result.push(event);
    expect(result).toMatchObject([
      { type: "error", message: "MCP connection changed before the call could run" },
    ]);
    expect(toolResult).not.toHaveBeenCalled();
  } finally {
    await connector.close();
  }
});

it("refuses dispatch when an organization connection changes during session selection", async () => {
  const { assignment, connector, context, path, toolResult, findFirst } =
    scopedMcpFixture("fixture-org");
  try {
    const tools = await connector.discoverTools(context);
    const wrapper = tools.find((tool) => tool.route?.toolName === "call")!;
    const scope = wrapper.batch!.approvalScope!;
    expect(scope.connectionRevision).toBe(assignment.server.revision);
    const approvalBinding = await scope.resolve([path], context.signal);
    expect(approvalBinding).toBeDefined();
    toolResult.mockClear();
    findFirst.mockResolvedValueOnce(assignment).mockResolvedValueOnce({
      ...assignment,
      server: { ...assignment.server, endpoint: "https://changed.example.test/mcp", revision: 2 },
    });
    const events = [];
    for await (const event of connector.execute(
      {
        tool: wrapper.name,
        route: wrapper.route,
        args: { calls: { path, input: {} } },
        executionId: "dispatch",
        approvalBinding,
      },
      context,
    ))
      events.push(event);
    expect(events).toEqual([
      { type: "error", message: "MCP connection changed before the call could run" },
    ]);
    expect(toolResult).not.toHaveBeenCalled();
  } finally {
    await connector.close();
  }
});

it.each(["keep", "revoke", "unassign"])(
  "asks for a verified action and rechecks access after input (%s)",
  async (mode) => {
    const { connector, context, path, toolResult, assignment, findFirst } = scopedMcpFixture("org");
    try {
      const tools = await connector.discoverTools(context);
      const wrapper = tools.find((tool) => tool.route?.toolName === "call")!;
      const approvalBinding = await wrapper.batch!.approvalScope!.resolve([path], context.signal);
      expect(approvalBinding).toBeDefined();
      toolResult
        .mockReturnValueOnce({
          resultType: "input_required",
          requestState: "pending",
          inputRequests: {
            confirm: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "Rename this note?",
                requestedSchema: {
                  type: "object",
                  required: ["confirm"],
                  properties: { confirm: { type: "boolean", title: "Confirm" } },
                },
              },
            },
          },
        })
        .mockReturnValueOnce({ content: [{ type: "text", text: "Renamed" }] });
      const askPerson = vi.fn(async () => {
        if (mode === "revoke") assignment.server.organizationTools = ["describe"];
        if (mode === "unassign") findFirst.mockResolvedValue(null);
        return {
          action: "accept" as const,
          values: { confirm: true },
        };
      });
      const results = [];
      for await (const event of connector.execute(
        {
          tool: wrapper.name,
          route: wrapper.route,
          args: { calls: { path, input: {} } },
          executionId: "dispatch",
          approvalBinding,
        },
        { ...context, askPerson },
      ))
        results.push(event);
      expect(askPerson).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "Rename this note?" }),
        expect.any(AbortSignal),
      );
      if (mode !== "keep") {
        expect(toolResult.mock.calls).toHaveLength(2);
        expect(results).toEqual([
          { type: "error", message: "MCP connection changed before the call could run" },
        ]);
        return;
      }
      expect(results).toEqual([
        { type: "result", data: { content: [{ type: "text", text: "Renamed" }] } },
      ]);
    } finally {
      await connector.close();
    }
  },
);

it("preserves explicit MCP read-only annotations for unattended consumers", async () => {
  const state = {
    failNext: false,
    initializations: 0,
    tools: [
      { name: "read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      { name: "write", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
      { name: "unknown", inputSchema: { type: "object" } },
      {
        name: "contradicts",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true, destructiveHint: true },
      },
    ],
  };
  vi.stubGlobal("fetch", mcpFetch(state));
  const connector = new McpConnector(
    {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: { findMany: vi.fn(async () => [ASSIGNMENT]) },
    } as never,
    new EncryptedSecretStore("fake-key"),
    { network: TEST_NETWORK },
  );
  try {
    const tools = await connector.discoverTools({
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    });
    expect(tools.map((tool) => tool.readOnly)).toEqual([true, false, undefined, false]);
    // The server's own hint is never vetted: only the registry marks a provider's reads.
    expect(tools.some((tool) => tool.readOnlyVetted)).toBe(false);
  } finally {
    await connector.close();
  }
});

it.each([
  ["https://connect.composio.dev/mcp", true],
  ["https://app.composio.dev/tool_router/v3/trs_example/mcp", true],
  ["https://mcp.example.test/mcp", false],
  ["https://connect.composio.dev.example.test/mcp", false],
])("recognizes batch shape and checks draft eligibility for %s", async (endpoint, hasDrafts) => {
  const state = {
    failNext: false,
    initializations: 0,
    tools: [
      { name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object" } },
      { name: "COMPOSIO_SEARCH_TOOLS", inputSchema: { type: "object" } },
    ],
  };
  vi.stubGlobal("fetch", mcpFetch(state, endpoint));
  const connector = new McpConnector(
    {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [{ ...ASSIGNMENT, server: { ...SERVER, endpoint } }]),
      },
    } as never,
    new EncryptedSecretStore("fake-key"),
    { network: TEST_NETWORK },
  );
  try {
    const tools = await connector.discoverTools({
      operationId: "test",
      traceId: "test",
      spaceId: "w1",
      userId: "u1",
      botId: "bot-1",
      signal: new AbortController().signal,
    });
    expect(
      tools.map((tool) => [
        tool.name.endsWith("__COMPOSIO_MULTI_EXECUTE_TOOL"),
        tool.batch?.action,
      ]),
    ).toEqual([
      [true, "tool_slug"],
      [false, undefined],
    ]);
    expect(Boolean(tools[0]?.batch?.outgoingDrafts?.GMAIL_SEND_EMAIL)).toBe(hasDrafts);
  } finally {
    await connector.close();
  }
});

it("drops a text block that repeats structuredContent while keeping errors intact", async () => {
  const payload = { id: "page-1", text: "Full page content" };
  const state = {
    failNext: false,
    initializations: 0,
    callResult: {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
    } as Record<string, unknown>,
  };
  vi.stubGlobal("fetch", mcpFetch(state));
  const connector = new McpConnector(
    {
      mcpServer: NO_SHARED_SERVERS,
      spacePolicy: { findUnique: async () => null },
      botMcpServer: {
        findMany: vi.fn(async () => [ASSIGNMENT]),
        findFirst: vi.fn(async () => ASSIGNMENT),
      },
    } as never,
    new EncryptedSecretStore("fake-key"),
    { network: TEST_NETWORK },
  );
  const context = {
    operationId: "test",
    traceId: "test",
    spaceId: "w1",
    userId: "u1",
    botId: "bot-1",
    signal: new AbortController().signal,
  };
  try {
    const [tool] = await connector.discoverTools(context);
    const run = async () => {
      const events = [];
      for await (const event of connector.execute(
        { tool: tool!.name, args: {}, executionId: "call-1", route: tool!.route },
        context,
      )) {
        events.push(event);
      }
      return events;
    };

    expect(await run()).toEqual([
      {
        type: "result",
        data: { content: [], structuredContent: payload },
      },
    ]);

    state.callResult = {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
      isError: true,
    };
    expect(await run()).toEqual([
      {
        type: "result",
        data: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
          isError: true,
        },
      },
    ]);
  } finally {
    await connector.close();
  }
});

it("does not record a missing client for a server nobody has signed in to yet", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = logicalHref(input, init);
      if (url === "https://mcp.example.test/mcp")
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate":
              'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
          },
        });
      if (url.includes("oauth-protected-resource"))
        return Response.json({
          resource: "https://mcp.example.test/mcp",
          authorization_servers: ["https://auth.example.test"],
        });
      return Response.json({
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }),
  );
  const writes = vi.fn().mockResolvedValue({ count: 1 });
  const prisma = {
    spacePolicy: { findUnique: async () => null },
    botMcpServer: { findMany: vi.fn(async () => []) },
    mcpServer: { ...NO_SHARED_SERVERS, updateMany: writes },
    secret: { findFirst: vi.fn(async () => null) },
  };
  const broker = new RealMcpOAuthBroker(prisma as never, {} as never, TEST_NETWORK);
  const connector = new McpConnector(
    prisma as never,
    {} as never,
    { network: TEST_NETWORK },
    broker,
  );
  try {
    const result = await connector.probe(SERVER as never, { spaceId: "w1", userId: "u1" });

    // Only a sign-in attempt can find that the authorization server has no registration.
    expect(result.status).toBe("error");
    expect(needsMcpOAuthClient(new Error(result.message ?? ""))).toBe(false);
  } finally {
    await connector.close();
  }
});

it("redacts a default client secret that is not part of the stored credential", async () => {
  const localAssignment = {
    ...ASSIGNMENT,
    server: { ...SERVER, endpoint: "http://localhost:8123/api/mcp", secretId: "secret-1" },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("rejected client default-secret", { status: 500 })),
  );
  const append = vi.fn().mockResolvedValue(undefined);
  const prisma = {
    mcpServer: NO_SHARED_SERVERS,
    spacePolicy: { findUnique: async () => null },
    botMcpServer: { findMany: vi.fn().mockResolvedValue([localAssignment]) },
    secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }) },
    run: { findUnique: vi.fn().mockResolvedValue({ threadId: "thread-1" }) },
    deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "u1" })) },
  };
  const oauth = {
    defaultClientSecrets: () => ["default-secret"],
    providerFor: vi.fn().mockResolvedValue(undefined),
  };
  const connector = new McpConnector(
    prisma as never,
    { load: vi.fn().mockReturnValue(JSON.stringify({})) } as never,
    { network: TEST_NETWORK, events: { append }, allowPrivateEndpoint: true },
    oauth as unknown as McpOAuthBroker,
  );

  await connector.discoverTools({
    spaceId: "w1",
    userId: "u1",
    botId: "bot-1",
    runId: "run-1",
    signal: new AbortController().signal,
  } as never);

  const reason = String(append.mock.calls[0]?.[0].payload.error);
  expect(reason).not.toContain("default-secret");
  expect(reason).toContain("[redacted]");
  await connector.close();
});
