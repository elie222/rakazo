import { TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { checkRoutineMcpWatch, mcpWatchOutcome } from "../../routines/routine-mcp-watch.js";
import { redactMcpEventNote, routineMcpEventNote } from "../../routines/routine-watch.prompt.js";
import { VaultKeyUnavailableError } from "../../secrets/vault/vault-redaction.js";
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
    material?: OAuthMaterial;
    provider?: StoredMcpOAuthProvider;
  } = {},
) {
  const findFirst = vi.fn(async () => (options.authorized === false ? null : server));
  const prisma = {
    bot: { findFirst: vi.fn(async () => ({ id: scope.botId })) },
    mcpServer: { findFirst },
    secret: { findFirst: vi.fn(async () => ({ id: "secret-1", ciphertext: "fake-cipher" })) },
  } as unknown as PrismaClient;
  const secretStore = {
    load: vi.fn(async () => JSON.stringify(options.material ?? { secret: "fake-credential" })),
  } as unknown as SecretStore;
  const oauth = { providerFor: vi.fn(async () => options.provider) } as unknown as McpOAuthBroker;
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

  it("hides the routine's other values in event payloads, read only when an event brings data", async () => {
    const token = 'quoted"cred\nential-0123456789';
    const empty = {
      resultType: "complete",
      events: [],
      cursor: "next",
      hasMore: false,
    };
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [{ ...occurrence, data: { token, user: "dana" } }],
        hasMore: false,
      }),
      discover(),
      listEvent(),
      success(empty),
    ]);
    const redactions = vi.fn(async () => [token]);

    await expect(client.poll(scope, selection, undefined, redactions)).resolves.toMatchObject({
      events: [{ data: '{"token":"[redacted]","user":"dana"}' }],
    });
    expect(redactions).toHaveBeenCalledOnce();

    await client.poll(scope, selection, { revision: 3, cursor: "current" }, redactions);
    expect(redactions).toHaveBeenCalledOnce();
  });

  it("hides a value before the routine's note can cut through it", async () => {
    const token = 'quoted"cred\nential-0123456789';
    // Serialized, the value begins before the note's 2,000-character cut and ends after it.
    const data = { pad: "x".repeat(1_975), token, tail: "y".repeat(100) };
    const serialized = JSON.stringify(data);
    expect(serialized.indexOf("quoted")).toBeLessThan(2_000);
    expect(serialized.indexOf("ential")).toBeGreaterThan(2_000);
    const { client } = fixture([
      discover(),
      listEvent(),
      success({ resultType: "complete", events: [{ ...occurrence, data }], hasMore: false }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => [token]);
    const { batch } = mcpWatchOutcome(poll, null, new Date(occurrence.timestamp));
    if (!batch) throw new Error("expected a batch");
    const note = routineMcpEventNote(batch);

    // Still cut at the same place, with the rest of the payload up to it kept.
    expect(note).toContain('"payloadTruncated":true');
    expect(note).toContain("x".repeat(1_975));
    expect(note).not.toContain("quoted");
    expect(note).not.toContain("ential");
  });

  it("hides a whole-object value whole when a field inside it is a value too", async () => {
    // The object is one of the routine's values, as its JSON reads, and so is a word inside it.
    // Hidden field by field first, the word would rewrite the object, which then no longer
    // matched, and its other field would reach the note.
    const object = { k: "inner", v: "second" };
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [{ ...occurrence, data: { event: object, n: 1 } }],
        hasMore: false,
      }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => [
      JSON.stringify(object),
      "inner",
    ]);

    expect(poll.events[0]?.data).toBe('{"event":"[redacted]","n":1}');
  });

  it("keeps a payload that is only a number as JSON", async () => {
    // A number has no quotes to carry the marker, so it takes it as a JSON string and the payload
    // still reads as JSON. A number that holds none of the values stays as written.
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [
          { ...occurrence, eventId: "pin", data: 123456 },
          { ...occurrence, eventId: "total", data: 20 },
        ],
        hasMore: false,
      }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => ["123456"]);

    expect(poll.events.map((event) => event.data)).toEqual(['"[redacted]"', "20"]);
  });

  it("keeps event data valid JSON when a hidden value spans JSON structure", async () => {
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [{ ...occurrence, data: { status: "ready", next: "queued" } }],
        hasMore: false,
      }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => ['"status":"ready"']);

    const data = poll.events[0]?.data;
    expect(data).toBeDefined();
    expect(() => JSON.parse(data!)).not.toThrow();
    expect(data).not.toContain('"status":"ready"');
    expect(data).not.toContain('\\"status\\":\\"ready\\"');
    expect(JSON.parse(data!)).toBe('{[redacted],"next":"queued"}');
  });

  it("hides cross-field values even when one begins with the redaction marker", async () => {
    const first = '[redacted]","mid":"tok-one"';
    const second = '"end":"tok-two"';
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [
          { ...occurrence, data: { lead: "[redacted]", mid: "tok-one", end: "tok-two", ok: 1 } },
        ],
        hasMore: false,
      }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => [first, second]);

    const data = poll.events[0]?.data;
    expect(data).toBeDefined();
    expect(() => JSON.parse(data!)).not.toThrow();
    expect(data).not.toContain("tok-one");
    expect(data).not.toContain("tok-two");
  });

  it("does not drop second-pass redaction when a hidden value matches part of the redaction marker", async () => {
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [{ ...occurrence, data: { a: "redtail", b: "ok" } }],
        hasMore: false,
      }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => ["red", "acted]tail"]);

    const data = poll.events[0]?.data;
    expect(data).toBeDefined();
    expect(() => JSON.parse(data!)).not.toThrow();
    expect(data).not.toContain("acted]tail");
    expect(data).not.toContain("tail");
  });

  it("replaces a payload too deeply nested to serialize again, and still returns the batch", async () => {
    // Deeper than any call stack holds a frame per level, and still inside the response's size
    // limit.
    const depth = 100_000;
    const data = `${"[".repeat(depth)}"fake-credential"${"]".repeat(depth)}`;
    const batch =
      `{"jsonrpc":"2.0","id":1,"result":{"resultType":"complete","events":[` +
      `{"eventId":"event-1","name":"${occurrence.name}","timestamp":"${occurrence.timestamp}","data":${data}}` +
      '],"hasMore":false}}';
    const { client } = fixture([discover(), listEvent(), new Response(batch)]);

    await expect(client.poll(scope, selection)).resolves.toMatchObject({
      events: [{ eventId: "event-1", data: '{"ok":true}' }],
    });
  });

  it("hides a value inside a field's own JSON text whole, not line by line", async () => {
    const key = "-----BEGIN FAKE KEY-----\nAAAlongsecretbody0123456789";
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [{ ...occurrence, data: { config: JSON.stringify({ note: key }) } }],
        hasMore: false,
      }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => [key]);
    const { batch } = mcpWatchOutcome(poll, null, new Date(occurrence.timestamp));
    if (!batch) throw new Error("expected a batch");
    const note = routineMcpEventNote(batch);
    const assembled = redactMcpEventNote(note, [key]);

    // The field carries JSON as text, so the key reads only escaped there; its long line must
    // not mask alone and leave the key's first line behind, cut or not.
    for (const text of [poll.events[0]?.data ?? "", note, assembled]) {
      expect(text).not.toContain("BEGIN");
      expect(text).not.toContain("AAAlong");
    }
    expect(assembled).toContain("[redacted]");
  });

  it("hides a twice-escaped value inside a field's own JSON text whole", async () => {
    const key = "-----BEGIN FAKE KEY-----\nAAAlongsecretbody0123456789";
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [
          { ...occurrence, data: { config: JSON.stringify(JSON.stringify({ note: key })) } },
        ],
        hasMore: false,
      }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => [key]);
    const { batch } = mcpWatchOutcome(poll, null, new Date(occurrence.timestamp));
    if (!batch) throw new Error("expected a batch");
    const note = routineMcpEventNote(batch);

    expect(note).not.toContain("BEGIN");
    expect(note).not.toContain("AAAlong");
    expect(note).toContain("[redacted]");
  });

  it("hides a value a field's JSON text keeps behind any escape a serializer writes", async () => {
    // Python's json.dumps writes each character outside ASCII as `\uXXXX`. As written, not even
    // the long line of the value is in the field, and its short first line would stay readable.
    const key = '-----BEGIN FAKE KEY-----\n"AAAlongsecretbody0123456789éł\ud83d\ude42';
    const config =
      '{"note": "-----BEGIN FAKE KEY-----\\n\\"AAAlongsecretbody0123456789\\u00e9\\u0142\\ud83d\\ude42"}';
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [{ ...occurrence, data: { config } }],
        hasMore: false,
      }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => [key]);
    const { batch } = mcpWatchOutcome(poll, null, new Date(occurrence.timestamp));
    if (!batch) throw new Error("expected a batch");
    const note = routineMcpEventNote(batch);

    // Hidden whole where the field carries it, before the note's cut; the rest reads as written.
    expect(poll.events[0]?.data).toBe(JSON.stringify({ config: '{"note": "[redacted]"}' }));
    expect(note).not.toContain("BEGIN");
    expect(note).not.toContain("AAAlong");
    expect(note).not.toContain("\\u00e9");
  });

  it("hides a value a field quotes twice, behind escaped slashes and non-ASCII escapes", async () => {
    // PHP's json_encode writes `/` as `\/` and each character outside ASCII as `\uXXXX`.
    const key = "-----BEGIN FAKE KEY-----\nAAAAlong/secretbody0123456789é";
    const inner = '{"note": "-----BEGIN FAKE KEY-----\\nAAAAlong\\/secretbody0123456789\\u00e9"}';
    // The field quotes that JSON again. It is ASCII, so every serializer writes it this way.
    const config = JSON.stringify(inner);
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [{ ...occurrence, data: { config } }],
        hasMore: false,
      }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => [key]);
    const { batch } = mcpWatchOutcome(poll, null, new Date(occurrence.timestamp));
    if (!batch) throw new Error("expected a batch");

    expect(poll.events[0]?.data).toBe(
      JSON.stringify({ config: JSON.stringify('{"note": "[redacted]"}') }),
    );
    expect(routineMcpEventNote(batch)).not.toContain("AAAAlong");
  });

  it("hides a value ending on a backslash inside a field's JSON text, keeping its closing quote", async () => {
    // The value's last backslash is the first half of a `\\` the field's JSON string closes
    // after. The marker takes the escape whole and leaves the quote, so the field still reads
    // as JSON.
    const key = "tok_abc\\";
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [{ ...occurrence, data: { config: JSON.stringify({ msg: key }) } }],
        hasMore: false,
      }),
    ]);

    const poll = await client.poll(scope, selection, undefined, async () => [key]);

    expect(poll.events[0]?.data).toBe(JSON.stringify({ config: '{"msg":"[redacted]"}' }));
    const config = JSON.parse(poll.events[0]!.data) as { config: string };
    expect(JSON.parse(config.config)).toEqual({ msg: "[redacted]" });
    expect(config.config).not.toContain("\\");
  });

  it("rethrows a key-manager outage behind the poll as itself, not an MCP server failure", async () => {
    const timeout = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    const reset = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    const outage = (cause: unknown) => async () => {
      throw new VaultKeyUnavailableError(cause);
    };
    const events = () =>
      success({
        resultType: "complete",
        events: [{ ...occurrence, data: { user: "dana" } }],
        hasMore: false,
      });

    const timedOut = fixture([discover(), listEvent(), events()]);
    await expect(
      timedOut.client.poll(scope, selection, undefined, outage(timeout)),
    ).rejects.toMatchObject({ name: "VaultKeyUnavailableError", cause: timeout });
    const dropped = fixture([discover(), listEvent(), events()]);
    await expect(
      dropped.client.poll(scope, selection, undefined, outage(reset)),
    ).rejects.toBeInstanceOf(VaultKeyUnavailableError);
  });

  it("hands the routine watch a key-manager outage, not a retryable check failure", async () => {
    const timeout = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
    const { client } = fixture([
      discover(),
      listEvent(),
      success({
        resultType: "complete",
        events: [{ ...occurrence, data: { user: "dana" } }],
        hasMore: false,
      }),
    ]);
    const routine = {
      id: "routine-1",
      spaceId: scope.spaceId,
      userId: scope.userId,
      botId: scope.botId,
      watch: { kind: "mcp" },
      watchState: null,
    };

    await expect(
      checkRoutineMcpWatch(client, routine, selection, new Date(occurrence.timestamp), async () => {
        throw new VaultKeyUnavailableError(timeout);
      }),
    ).rejects.toBeInstanceOf(VaultKeyUnavailableError);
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
