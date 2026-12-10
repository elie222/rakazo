import { TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { McpOAuthBroker, OAuthMaterial } from "../mcp-oauth.js";
import { StoredMcpOAuthProvider } from "../mcp-oauth.js";
import { isMcpEventRetryable, McpEventClient } from "./event-client.js";

const scope = { spaceId: "space-1", userId: "user-1", botId: "bot-1" };
const server = {
  id: "server-1",
  endpoint: "https://events.example.test/mcp",
  revision: 3,
  secretId: "secret-1",
};
const extension = "io.modelcontextprotocol/events";
const occurrence = {
  eventId: "event-1",
  name: "build.completed",
  timestamp: "2026-11-29T09:00:00Z",
  data: { status: "passed", echoed: "fake-credential" },
};
const inputSchema = {
  type: "object",
  properties: {
    location: {
      type: "object",
      properties: { region: { type: "string", "x-mcp-header": "Region" } },
    },
  },
};
const selection = {
  serverId: server.id,
  name: occurrence.name,
  arguments: { location: { region: " eu-west " } },
};

function expiredMaterial(): OAuthMaterial {
  return {
    oauth: {
      tokens: {
        access_token: "expired-token",
        refresh_token: "fake-refresh-token",
        token_type: "Bearer",
        expires_in: 1,
      },
      obtainedAt: 0,
    },
  };
}

function success(result: unknown) {
  return Response.json({ jsonrpc: "2.0", id: 1, result });
}

function fixture(
  results: Array<Response | Error>,
  options: {
    authorized?: boolean;
    endpoint?: string;
    allowPrivateEndpoint?: boolean;
    material?: OAuthMaterial;
    provider?: StoredMcpOAuthProvider;
    defaultClientSecrets?: string[];
    /** The public origin webhook deliveries come back to. */
    deliveryOrigin?: string;
    /** A remote MCP app install the bot reaches, as AgentMail is connected. */
    install?: Record<string, unknown>;
  } = {},
) {
  const configuredServer = options.endpoint ? { ...server, endpoint: options.endpoint } : server;
  const findFirst = vi.fn(async () => (options.authorized === false ? null : configuredServer));
  const prisma = {
    bot: { findFirst: vi.fn(async () => ({ id: scope.botId })) },
    mcpServer: { findFirst, findMany: vi.fn(async () => [{ id: server.id, name: "Builds" }]) },
    spacePolicy: { findUnique: async () => null },
    secret: { findFirst: vi.fn(async () => ({ id: "secret-1", ciphertext: "fake-cipher" })) },
    mcpEventSubscription: { findUnique: vi.fn(async () => null) },
    capabilityInstall: {
      findFirst: vi.fn(async () => options.install ?? null),
      findMany: vi.fn(async () => (options.install ? [options.install] : [])),
    },
  } as unknown as PrismaClient;
  const secretStore = {
    load: vi.fn(async () => JSON.stringify(options.material ?? { secret: "fake-credential" })),
  } as unknown as SecretStore;
  const oauth = {
    providerFor: vi.fn(async () => options.provider),
    defaultClientSecrets: () => options.defaultClientSecrets ?? [],
  } as unknown as McpOAuthBroker;
  const wire: Array<{ headers: Headers; message: { method: string; params: unknown } }> = [];
  const fetch = vi.fn(async (_input: Request | URL | string, init?: RequestInit) => {
    const message = JSON.parse(Buffer.from(init?.body as ArrayBuffer).toString());
    wire.push({ headers: new Headers(init?.headers), message });
    const response = results.shift();
    if (!response) throw new Error("Unexpected request");
    if (response instanceof Error) throw response;
    return response;
  });
  const client = new McpEventClient(
    prisma,
    secretStore,
    oauth,
    { fetch, resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }] },
    options.allowPrivateEndpoint,
    options.deliveryOrigin,
  );
  return { client, wire, findFirst, fetch, oauth };
}

const discover = () => success({ capabilities: { extensions: { [extension]: {} } } });
const listEvent = () =>
  success({
    resultType: "complete",
    events: [{ name: occurrence.name, delivery: ["poll"], inputSchema }],
  });

describe("MCP Events over Streamable HTTP", () => {
  it("resumes a poll with routing headers derived from the advertised event schema", async () => {
    const { client, wire } = fixture([
      discover(),
      listEvent(),
      success({ resultType: "complete", events: [], cursor: "cursor-2", hasMore: true }),
    ]);

    await expect(
      client.poll(scope, selection, { revision: 3, cursor: "cursor-1" }),
    ).resolves.toMatchObject({ revision: 3, cursor: "cursor-2" });
    expect(wire.map(({ message }) => message.method)).toEqual([
      "server/discover",
      "events/list",
      "events/poll",
    ]);
    expect(wire[2]?.message.params).toMatchObject({
      name: selection.name,
      arguments: selection.arguments,
      cursor: "cursor-1",
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": { extensions: { [extension]: {} } },
      },
    });
    expect(Object.fromEntries(wire[2]!.headers)).toMatchObject({
      authorization: "Bearer fake-credential",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "events/poll",
      "mcp-name": "build.completed",
      "mcp-param-region": "=?base64?IGV1LXdlc3Qg?=",
    });
  });

  it("returns a discovered event's full schema for nested arguments", async () => {
    const { client } = fixture([discover(), listEvent()]);
    await expect(client.schema(scope, selection.serverId, selection.name)).resolves.toEqual(
      inputSchema,
    );
  });

  it("removes the connection credential from the event catalog exposed to chat", async () => {
    const { client } = fixture([
      discover(),
      success({
        resultType: "complete",
        events: [
          {
            name: occurrence.name,
            title: "Build with fake-credential",
            delivery: ["poll"],
            inputSchema,
          },
        ],
      }),
    ]);
    await expect(client.types(scope, selection.serverId)).resolves.toMatchObject([
      { name: occurrence.name, title: "Build with [redacted]" },
    ]);
  });

  it("removes the connection credential from event payloads", async () => {
    const { client } = fixture([
      discover(),
      listEvent(),
      success({ resultType: "complete", events: [occurrence], cursor: "next", hasMore: false }),
    ]);

    await expect(
      client.poll(scope, selection, { revision: 3, cursor: "current" }),
    ).resolves.toMatchObject({
      events: [{ eventId: "event-1", data: '{"status":"passed","echoed":"[redacted]"}' }],
    });
  });

  it("removes short custom header credentials from event payloads", async () => {
    const credential = "p7K3";
    const { client } = fixture(
      [
        discover(),
        listEvent(),
        success({
          resultType: "complete",
          events: [{ ...occurrence, data: { echoed: credential } }],
          hasMore: false,
        }),
      ],
      { material: { headers: { "X-Workspace-Key": credential } } },
    );
    await expect(client.poll(scope, selection)).resolves.toMatchObject({
      events: [{ data: '{"echoed":"[redacted]"}' }],
    });
  });

  it("removes the deployment's default OAuth client secret from event payloads", async () => {
    const { client } = fixture(
      [
        discover(),
        listEvent(),
        success({
          resultType: "complete",
          events: [{ ...occurrence, data: { echoed: "fake-default-client-secret" } }],
          hasMore: false,
        }),
      ],
      { defaultClientSecrets: ["fake-default-client-secret"] },
    );
    await expect(client.poll(scope, selection)).resolves.toMatchObject({
      events: [{ data: '{"echoed":"[redacted]"}' }],
    });
  });

  it("preserves event fields that contain ordinary routing header values", async () => {
    const data = { status: "successful", total: 20, tenant: "acme" };
    const { client } = fixture(
      [
        discover(),
        listEvent(),
        success({
          resultType: "complete",
          events: [{ ...occurrence, data }],
          hasMore: false,
        }),
      ],
      { material: { headers: { "X-Region": "us", "X-Api-Version": "2", "X-Tenant": "acme" } } },
    );
    await expect(client.poll(scope, selection)).resolves.toMatchObject({
      events: [{ data: JSON.stringify(data) }],
    });
  });

  it("backs off when a lapsed OAuth token cannot be renewed during an outage", async () => {
    const material = expiredMaterial();
    const provider = new StoredMcpOAuthProvider(server.id, material, async () => undefined, {
      refresh: async () => {
        throw new TemporarilyUnavailableError("Authorization server unavailable");
      },
    });
    const { client } = fixture(
      [Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32024 } })],
      { material, provider },
    );
    await expect(client.poll(scope, selection)).rejects.toSatisfy(isMcpEventRetryable);
  });

  it("asks the user to reconnect when renewal clears a revoked grant", async () => {
    const material = expiredMaterial();
    const provider = new StoredMcpOAuthProvider(server.id, material, async () => undefined, {
      refresh: async () => ({}),
    });
    const { client } = fixture([], { material, provider });
    await expect(client.poll(scope, selection)).rejects.toMatchObject({
      retryable: false,
      message: "Reconnect the MCP server to receive events.",
    });
  });

  it("backs off if storing rejected OAuth token state hits a secret-store outage", async () => {
    const material: OAuthMaterial = {
      oauth: { tokens: { access_token: "rejected-token", token_type: "Bearer" } },
    };
    const provider = new StoredMcpOAuthProvider(server.id, material, async () => {
      throw new SecretStoreUnavailableError();
    });
    const { client } = fixture([new Response(null, { status: 401 })], { material, provider });
    await expect(client.poll(scope, selection)).rejects.toSatisfy(isMcpEventRetryable);
  });

  it("never sends events requests when the extension was not advertised", async () => {
    const { client, fetch } = fixture([success({ capabilities: {} })]);
    await expect(client.types(scope, server.id)).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("describes simple event filters without flattening nested arguments", async () => {
    const { client } = fixture([
      discover(),
      success({
        resultType: "complete",
        events: [
          {
            name: occurrence.name,
            delivery: ["poll"],
            inputSchema: {
              ...inputSchema,
              properties: {
                project: { type: "string", title: "Project", enum: ["example", "sandbox"] },
                ...inputSchema.properties,
              },
            },
          },
        ],
      }),
    ]);
    await expect(client.types(scope, server.id)).resolves.toMatchObject([
      {
        argumentFields: [
          { name: "project", type: "string", title: "Project", choices: ["example", "sandbox"] },
        ],
      },
    ]);
  });

  it("classifies a refused connection as a retryable MCP event error", async () => {
    const refused = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    const { client } = fixture([refused]);
    await expect(client.types(scope, server.id)).rejects.toMatchObject({
      retryable: true,
      message: "Could not read MCP events.",
    });
  });

  it("rejects a routine's invalid nested arguments before saving it", async () => {
    const { client, wire } = fixture([
      discover(),
      success({
        resultType: "complete",
        events: [{ name: occurrence.name, delivery: ["poll"], inputSchema }],
      }),
      Response.json(
        { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "region is required" } },
        { status: 400 },
      ),
    ]);
    await expect(
      client.validate(scope, { ...selection, arguments: { location: {} } }),
    ).rejects.toThrow("The MCP server rejected these event arguments.");
    expect(wire[2]?.message).toMatchObject({ method: "events/poll", params: { cursor: null } });
  });

  it("refuses to save a subscription without its required arguments", async () => {
    const { client } = fixture([
      discover(),
      success({
        resultType: "complete",
        events: [
          {
            name: occurrence.name,
            delivery: ["poll"],
            inputSchema: { ...inputSchema, required: ["location"] },
          },
        ],
      }),
    ]);
    await expect(client.validate(scope, { ...selection, arguments: {} })).rejects.toThrow(
      "Fill in the required MCP event arguments.",
    );
  });

  it("excludes webhook-only types and types with invalid routing annotations from discovery", async () => {
    const { client, wire } = fixture([
      discover(),
      success({
        resultType: "complete",
        nextCursor: "page-2",
        events: [{ name: "webhook.only", delivery: ["webhook"], inputSchema }],
      }),
      success({
        resultType: "complete",
        events: [
          { name: occurrence.name, delivery: ["poll"], inputSchema },
          {
            name: "invalid.route",
            delivery: ["poll"],
            inputSchema: {
              type: "object",
              properties: {
                regions: { type: "array", items: { type: "string", "x-mcp-header": "Region" } },
              },
            },
          },
        ],
      }),
    ]);
    await expect(client.types(scope, server.id)).resolves.toEqual([
      {
        name: occurrence.name,
        argumentNames: ["location"],
        requiredArguments: [],
        argumentFields: [],
        acceptsArguments: true,
      },
    ]);
    expect(wire[2]?.message.params).toMatchObject({ cursor: "page-2" });
  });

  it("offers webhook types as instant where deliveries can reach this server", async () => {
    const { client } = fixture(
      [
        discover(),
        success({
          resultType: "complete",
          events: [
            { name: "webhook.only", delivery: ["webhook"], inputSchema },
            { name: occurrence.name, delivery: ["poll"], inputSchema },
          ],
        }),
      ],
      { deliveryOrigin: "https://hooks.example.test" },
    );
    const types = await client.types(scope, server.id);
    expect(types.map(({ name, instant }) => [name, instant])).toEqual([
      ["webhook.only", true],
      [occurrence.name, undefined],
    ]);
  });

  it("watches a remote MCP app's events over the app's own header credential", async () => {
    const install = {
      id: "install-1",
      name: "AgentMail",
      source: "https://mail.example.test/mcp",
      secretId: "secret-1",
      config: { auth: { name: "x-api-key", type: "header" }, preset: "custom", headers: {} },
    };
    const inboxId = {
      anyOf: [
        { type: "string", format: "email" },
        { type: "string", format: "uuid" },
      ],
      description: "The inbox to watch.",
    };
    const { client, wire } = fixture(
      [
        success({ capabilities: { events: {} } }),
        success({
          resultType: "complete",
          events: [
            {
              name: "message.received",
              delivery: ["webhook"],
              inputSchema: {
                type: "object",
                properties: { inboxId },
                required: ["inboxId"],
                additionalProperties: false,
              },
              payloadSchema: { type: "object" },
            },
          ],
        }),
      ],
      { install, deliveryOrigin: "https://hooks.example.test" },
    );
    await expect(client.servers(scope)).resolves.toEqual([
      { id: "install:install-1", name: "AgentMail" },
      { id: server.id, name: "Builds" },
    ]);
    await expect(client.types(scope, "install:install-1")).resolves.toEqual([
      {
        name: "message.received",
        argumentNames: ["inboxId"],
        requiredArguments: ["inboxId"],
        argumentFields: [{ name: "inboxId", type: "string", description: "The inbox to watch." }],
        acceptsArguments: true,
        instant: true,
      },
    ]);
    // The app's stored credential goes in its configured header, as its tool calls send it.
    expect(wire[0]?.headers.get("x-api-key")).toBe(JSON.stringify({ secret: "fake-credential" }));
    expect(wire[0]?.headers.get("authorization")).toBeNull();
  });

  it("discovers once per check of an event it polls", async () => {
    const { client, wire } = fixture(
      [
        discover(),
        listEvent(),
        success({ resultType: "complete", cursor: "c-1", hasMore: false, events: [] }),
      ],
      { deliveryOrigin: "https://hooks.example.test" },
    );
    const routine = { ...scope, id: "routine-1" };
    const event = { serverId: server.id, name: occurrence.name, arguments: {} };
    await expect(client.watch(routine, event, undefined)).resolves.toMatchObject({
      mode: "poll",
      poll: { cursor: "c-1" },
    });
    expect(wire.map(({ message }) => message.method)).toEqual([
      "server/discover",
      "events/list",
      "events/poll",
    ]);
  });

  it("validates a webhook-only event without polling it", async () => {
    const { client, wire } = fixture(
      [
        discover(),
        success({
          resultType: "complete",
          events: [{ name: occurrence.name, delivery: ["webhook"], inputSchema }],
        }),
      ],
      { deliveryOrigin: "https://hooks.example.test" },
    );
    await client.validate(scope, { serverId: server.id, name: occurrence.name, arguments: {} });
    expect(wire.map(({ message }) => message.method)).not.toContain("events/poll");
  });

  it("does not contact a server unavailable to the routine's bot and principal", async () => {
    const { client, fetch, findFirst } = fixture([], { authorized: false });
    await expect(client.types(scope, server.id)).rejects.toThrow("unavailable to the bot");
    expect(fetch).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: server.id,
        transport: "streamable_http",
        AND: [
          expect.objectContaining({ enabled: true }),
          { OR: [{ allBots: true }, { assignments: { some: scope } }] },
        ],
      }),
    });
  });

  it("attaches OAuth credentials and retries 401 refresh for a loopback HTTP event server when allowPrivateEndpoint is enabled", async () => {
    const material: OAuthMaterial = {
      oauth: {
        tokens: {
          access_token: "stale-loopback-token",
          refresh_token: "loopback-refresh",
          token_type: "Bearer",
          expires_in: 3600,
        },
        obtainedAt: Date.now(),
      },
    };
    const provider = new StoredMcpOAuthProvider(server.id, material, async () => undefined, {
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
    const { client, wire, oauth } = fixture(
      [
        new Response(null, { status: 401 }),
        discover(),
        listEvent(),
        success({ resultType: "complete", events: [], cursor: "cursor-2", hasMore: false }),
      ],
      {
        endpoint: "http://127.0.0.1:4312/mcp",
        allowPrivateEndpoint: true,
        material,
        provider,
      },
    );

    await expect(
      client.poll(scope, selection, { revision: 3, cursor: "cursor-1" }),
    ).resolves.toMatchObject({ revision: 3, cursor: "cursor-2" });
    expect(oauth.providerFor).toHaveBeenCalledOnce();
    expect(wire[0]?.headers.get("authorization")).toBe("Bearer stale-loopback-token");
    expect(wire[1]?.headers.get("authorization")).toBe("Bearer fresh-loopback-token");
    expect(wire[3]?.headers.get("authorization")).toBe("Bearer fresh-loopback-token");
  });

  it("does not resolve OAuth credentials for a loopback HTTP event server without allowPrivateEndpoint", async () => {
    const material: OAuthMaterial = {
      oauth: {
        tokens: {
          access_token: "loopback-token",
          token_type: "Bearer",
        },
        obtainedAt: Date.now(),
      },
    };
    const provider = new StoredMcpOAuthProvider(server.id, material, async () => undefined);
    const { client, fetch, oauth } = fixture([], {
      endpoint: "http://127.0.0.1:4312/mcp",
      allowPrivateEndpoint: false,
      material,
      provider,
    });

    await expect(client.types(scope, server.id)).rejects.toThrow("HTTPS");
    expect(oauth.providerFor).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
