import type { SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { McpOAuthBroker } from "../mcp-oauth.js";
import { McpEventClient } from "./event-client.js";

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

function success(result: unknown) {
  return Response.json({ jsonrpc: "2.0", id: 1, result });
}

function fixture(results: Array<Response | Error>, options: { authorized?: boolean } = {}) {
  const findFirst = vi.fn(async () => (options.authorized === false ? null : server));
  const prisma = {
    bot: { findFirst: vi.fn(async () => ({ id: scope.botId })) },
    mcpServer: { findFirst },
    secret: { findFirst: vi.fn(async () => ({ id: "secret-1", ciphertext: "fake-cipher" })) },
  } as unknown as PrismaClient;
  const secretStore = {
    load: vi.fn(async () => JSON.stringify({ secret: "fake-credential" })),
  } as unknown as SecretStore;
  const oauth = { providerFor: vi.fn(async () => undefined) } as unknown as McpOAuthBroker;
  const wire: Array<{ headers: Headers; message: { method: string; params: unknown } }> = [];
  const fetch = vi.fn(async (_input: Request | URL | string, init?: RequestInit) => {
    const message = JSON.parse(Buffer.from(init?.body as ArrayBuffer).toString());
    wire.push({ headers: new Headers(init?.headers), message });
    const response = results.shift();
    if (!response) throw new Error("Unexpected request");
    if (response instanceof Error) throw response;
    return response;
  });
  const client = new McpEventClient(prisma, secretStore, oauth, {
    fetch,
    resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
  });
  return { client, wire, findFirst, fetch };
}

const discover = () => success({ capabilities: { extensions: { [extension]: {} } } });

describe("MCP Events over Streamable HTTP", () => {
  it("resumes a poll using the discovered routing headers, accepts SSE, and redacts payload credentials", async () => {
    const list = success({
      resultType: "complete",
      events: [{ name: occurrence.name, delivery: ["poll"], inputSchema }],
    });
    const result = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        resultType: "complete",
        events: [occurrence],
        cursor: "cursor-2",
        hasMore: true,
      },
    };
    const notification = { jsonrpc: "2.0", method: "notifications/progress", params: {} };
    const sse = new Response(
      `data: ${JSON.stringify(notification)}\n\ndata: ${JSON.stringify(result)}\n\n`,
      {
        headers: { "content-type": "text/event-stream" },
      },
    );
    const { client, wire } = fixture([discover(), list, sse]);

    await expect(
      client.poll(scope, selection, { revision: 3, cursor: "cursor-1" }),
    ).resolves.toMatchObject({
      revision: 3,
      cursor: "cursor-2",
      nextPollMs: 0,
      events: [{ eventId: "event-1", data: '{"status":"passed","echoed":"[redacted]"}' }],
    });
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

  it("never sends events requests when the extension was not advertised", async () => {
    const { client, fetch } = fixture([success({ capabilities: {} })]);
    await expect(client.types(scope, server.id)).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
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
        acceptsArguments: true,
      },
    ]);
    expect(wire[2]?.message.params).toMatchObject({ cursor: "page-2" });
  });

  it("does not contact a server unavailable to the routine's bot and principal", async () => {
    const { client, fetch, findFirst } = fixture([], { authorized: false });
    await expect(client.types(scope, server.id)).rejects.toThrow("unavailable to the bot");
    expect(fetch).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: server.id,
        enabled: true,
        transport: "streamable_http",
        AND: [expect.any(Object), { OR: [{ allBots: true }, { assignments: { some: scope } }] }],
      }),
    });
  });
});
