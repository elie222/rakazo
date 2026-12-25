import { queryObjects } from "node:v8";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpJsonSchemaValidator } from "./mcp-output-schema.js";
import { McpSession } from "./mcp-transport.js";

/** `\:` is a legal identity escape without the `u` flag and a SyntaxError with it.
 * PayPal's MCP server publishes a tool outputSchema that contains this pattern. */
const PAYPAL_STYLE_PATTERN = "^https\\:\\/\\/";

const PAYPAL_STYLE_OUTPUT_SCHEMA: JsonSchemaType = {
  type: "object",
  properties: {
    href: { type: "string", pattern: PAYPAL_STYLE_PATTERN },
    id: { type: "string" },
  },
  required: ["href", "id"],
  additionalProperties: false,
};

const UNICODE_OUTPUT_SCHEMA: JsonSchemaType = {
  type: "object",
  properties: {
    label: { type: "string", pattern: "^\\p{L}+$" },
  },
  required: ["label"],
  additionalProperties: false,
};

const FIXTURE_TOOLS = [
  {
    name: "checkout",
    description: "Tool whose output pattern is illegal under unicode regular expressions",
    inputSchema: { type: "object" },
    outputSchema: PAYPAL_STYLE_OUTPUT_SCHEMA,
  },
  {
    name: "label",
    description: "Tool whose output pattern needs unicode property escapes",
    inputSchema: { type: "object" },
    outputSchema: UNICODE_OUTPUT_SCHEMA,
  },
];

const TEST_NETWORK = {
  fetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init),
  resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
};

afterEach(() => {
  installLogger(createLogger({ service: "rakazo", level: "off", sinks: [] }));
});

function recordWarnings() {
  const sink = createTestSink();
  installLogger(createLogger({ service: "test", level: "warn", sinks: [sink] }));
  return sink;
}

function fixtureFetch(tools: unknown[] = FIXTURE_TOOLS, callResult?: Record<string, unknown>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const message = (await request.json()) as {
      id?: number;
      method?: string;
      params?: { arguments?: Record<string, unknown> };
    };
    if (message.method === "initialize") {
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "paypal-fixture", version: "1" },
        },
      });
    }
    if (message.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: { tools },
      });
    }
    if (message.method === "tools/call") {
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: callResult ?? {
          content: [{ type: "text", text: "ok" }],
          structuredContent: message.params?.arguments ?? {},
        },
      });
    }
    return new Response(null, { status: 202 });
  });
}

describe("MCP output schema patterns", () => {
  it("reproduces a pattern Ajv rejects only when the unicode flag is set", () => {
    expect(() => new RegExp(PAYPAL_STYLE_PATTERN, "u")).toThrow(SyntaxError);
    expect(() => new RegExp(PAYPAL_STYLE_PATTERN)).not.toThrow();
    expect(() => new AjvJsonSchemaValidator().getValidator(PAYPAL_STYLE_OUTPUT_SCHEMA)).toThrow(
      /Invalid escape/,
    );
  });

  it("repairs a schema that Ajv cached under an $id", () => {
    const compiler = createMcpJsonSchemaValidator();
    const id = "https://example.test/schemas/checkout";
    const repaired = compiler.getValidator({ $id: id, ...PAYPAL_STYLE_OUTPUT_SCHEMA });
    const unicode = compiler.getValidator({ $id: id, ...UNICODE_OUTPUT_SCHEMA });

    expect(repaired({ href: "not-a-url", id: "charge-1" })).toMatchObject({ valid: true });
    expect(repaired({ href: "not-a-url", id: 1 }).valid).toBe(false);
    expect(unicode({ label: "A1" }).valid).toBe(false);
    expect(unicode({ label: "É" })).toMatchObject({ valid: true });
  });

  it("drops only the illegal pattern and keeps validating the rest of that schema", () => {
    const sink = recordWarnings();
    const schema = structuredClone(PAYPAL_STYLE_OUTPUT_SCHEMA);
    const validate = createMcpJsonSchemaValidator().getValidator(schema);

    expect(schema).toEqual(PAYPAL_STYLE_OUTPUT_SCHEMA);
    expect(validate({ href: "not-a-url", id: "charge-1" })).toMatchObject({ valid: true });
    expect(validate({ href: "not-a-url", id: 1 }).valid).toBe(false);
    expect(validate({ href: "https://example.test/pay" }).valid).toBe(false);
    expect(sink.events).toEqual([
      expect.objectContaining({
        level: "warn",
        message:
          "mcp output schema pattern is invalid under unicode regular expressions; validating without it",
        patterns: [PAYPAL_STYLE_PATTERN],
        patternCount: 1,
      }),
    ]);
  });

  it.each(["const", "enum"])("preserves %s literals when repairing a pattern", (keyword) => {
    const literal = { pattern: "^https\\:" };
    const schema: JsonSchemaType = {
      type: "object",
      properties: {
        href: { type: "string", pattern: PAYPAL_STYLE_PATTERN },
        value: { [keyword]: keyword === "enum" ? [literal] : literal },
      },
      required: ["value"],
    };
    const original = structuredClone(schema);
    const validate = createMcpJsonSchemaValidator().getValidator(schema);

    expect(validate({ value: literal }).valid).toBe(true);
    expect(validate({ value: {} }).valid).toBe(false);
    expect(validate({ value: { pattern: "different" } }).valid).toBe(false);
    expect(schema).toEqual(original);
  });

  it.each(["default", "examples", "example"])(
    "preserves %s annotations when repairing a pattern",
    (keyword) => {
      const sink = recordWarnings();
      const literal = { pattern: "^https\\:" };
      const validate = createMcpJsonSchemaValidator().getValidator({
        type: "string",
        pattern: PAYPAL_STYLE_PATTERN,
        [keyword]: keyword === "examples" ? [literal] : literal,
      });

      expect(validate("text").valid).toBe(true);
      expect(sink.events).toEqual([
        expect.objectContaining({ patterns: [PAYPAL_STYLE_PATTERN], patternCount: 1 }),
      ]);
    },
  );

  it("preserves schema map entries named after keywords", () => {
    const validate = createMcpJsonSchemaValidator().getValidator({
      type: "object",
      properties: {
        href: { type: "string", pattern: PAYPAL_STYLE_PATTERN },
        pattern: { type: "string" },
        patternProperties: { type: "string" },
        const: { type: "string", pattern: PAYPAL_STYLE_PATTERN },
      },
      required: ["pattern", "patternProperties", "const"],
      additionalProperties: false,
    });

    expect(validate({ pattern: "text", patternProperties: "text", const: "text" }).valid).toBe(
      true,
    );
    expect(validate({ pattern: 1, patternProperties: "text", const: "text" }).valid).toBe(false);
    expect(validate({ pattern: "text", patternProperties: 1, const: "text" }).valid).toBe(false);
  });

  it("still applies unicode patterns on a schema that also has an illegal one", () => {
    const validate = createMcpJsonSchemaValidator().getValidator({
      type: "object",
      properties: {
        href: { type: "string", pattern: PAYPAL_STYLE_PATTERN },
        label: { type: "string", pattern: "^\\p{L}+$" },
      },
      required: ["label"],
      additionalProperties: false,
    });

    expect(validate({ label: "É", href: "not-a-url" })).toMatchObject({ valid: true });
    expect(validate({ label: "A1", href: "https://example.test" }).valid).toBe(false);
    expect(validate({ label: "É", href: 1 }).valid).toBe(false);
  });

  it("does not weaken a schema whose patterns already compile", () => {
    const sink = recordWarnings();
    const validate = createMcpJsonSchemaValidator().getValidator(UNICODE_OUTPUT_SCHEMA);

    expect(validate({ label: "É" })).toMatchObject({ valid: true });
    expect(validate({ label: "A1" }).valid).toBe(false);
    expect(validate({}).valid).toBe(false);
    expect(sink.events).toEqual([]);
  });

  it("repairs an illegal patternProperties key and still checks the other constraints", () => {
    const validate = createMcpJsonSchemaValidator().getValidator({
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      patternProperties: { [PAYPAL_STYLE_PATTERN]: { type: "number" } },
    });

    expect(validate({ id: "charge-1", "https://example.test": 2 })).toMatchObject({ valid: true });
    expect(validate({ id: "charge-1", "https://example.test": "text" }).valid).toBe(false);
    expect(validate({ id: 1 }).valid).toBe(false);
  });

  it("keeps a repaired patternProperties key on a closed object", () => {
    const validate = createMcpJsonSchemaValidator().getValidator({
      type: "object",
      patternProperties: { [PAYPAL_STYLE_PATTERN]: { type: "string" } },
      additionalProperties: false,
    });

    expect(validate({ "https://example.test/pay": "ok" })).toMatchObject({ valid: true });
    expect(validate({ "https://example.test/pay": 1 }).valid).toBe(false);
    expect(validate({ "http://example.test": "ok" }).valid).toBe(false);
  });

  it("keeps an escaped dash literal when repairing a patternProperties class", () => {
    const validate = createMcpJsonSchemaValidator().getValidator({
      type: "object",
      patternProperties: { "[a\\-z\\:]": { type: "string" } },
      additionalProperties: false,
    });

    expect(validate({ a: "ok", "-": "ok", ":": "ok" })).toMatchObject({ valid: true });
    expect(validate({ b: "ok" }).valid).toBe(false);
  });

  it("does not reject matches when a patternProperties key cannot be repaired", () => {
    // `a{` is a legacy pattern and a unicode syntax error, and it is not an identity escape.
    const validate = createMcpJsonSchemaValidator().getValidator({
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      patternProperties: { "a{": { type: "number" } },
      additionalProperties: false,
    });

    expect(validate({ id: "charge-1", "a{1}": 1 })).toMatchObject({ valid: true });
    expect(validate({ id: 1, "a{1}": 1 }).valid).toBe(false);
  });

  it("does not apply additionalProperties to a pattern key that was dropped", () => {
    const validate = createMcpJsonSchemaValidator().getValidator({
      type: "object",
      patternProperties: { "a{": { type: "number" } },
      additionalProperties: { type: "string" },
    });

    expect(validate({ "a{1}": 1 })).toMatchObject({ valid: true });
  });

  it("checks every subschema when pattern keys normalize to the same key", () => {
    const validate = createMcpJsonSchemaValidator().getValidator({
      type: "object",
      patternProperties: {
        ":": { type: "string", minLength: 2 },
        "\\:": { type: "string", maxLength: 3 },
      },
      additionalProperties: false,
    });

    expect(validate({ "a:b": "ok" })).toMatchObject({ valid: true });
    expect(validate({ ":": "x" }).valid).toBe(false);
    expect(validate({ "a:bcd": "long" }).valid).toBe(false);
    expect(validate({ other: "ok" }).valid).toBe(false);
  });

  it("repairs an escaped dash after an empty negated class", () => {
    const validate = createMcpJsonSchemaValidator().getValidator({
      type: "object",
      patternProperties: { "[^]\\-": { type: "number" } },
      additionalProperties: false,
    });

    expect(validate({ "a-": 1 })).toMatchObject({ valid: true });
    expect(validate({ "a-": "not-a-number" }).valid).toBe(false);
    expect(validate({ other: 1 }).valid).toBe(false);
  });

  it("keeps a repaired __proto__ pattern key", () => {
    const schema = {
      type: "object" as const,
      patternProperties: { "\\__proto__": { type: "number" } },
    };
    const open = createMcpJsonSchemaValidator().getValidator(schema);
    const closed = createMcpJsonSchemaValidator().getValidator({
      ...schema,
      additionalProperties: false,
    });

    expect(open(JSON.parse('{"__proto__":1}'))).toMatchObject({ valid: true });
    expect(open(JSON.parse('{"__proto__":"x"}')).valid).toBe(false);
    expect(closed(JSON.parse('{"__proto__":1}'))).toMatchObject({ valid: true });
    expect(closed(JSON.parse('{"other":1}')).valid).toBe(false);
  });

  it("repairs an invalid pattern in a keyword-named dependent schema", () => {
    const dependent = {
      properties: { href: { type: "string", pattern: PAYPAL_STYLE_PATTERN } },
      required: ["href"],
    };
    const validate = createMcpJsonSchemaValidator().getValidator({
      type: "object",
      properties: {
        id: { type: "string" },
        href: { type: "string" },
      },
      required: ["id"],
      // `dependencies` is the draft this compiler enforces. `dependentSchemas` is the same map;
      // an entry named `const` has to be walked as a schema either way.
      dependencies: { const: dependent },
      dependentSchemas: {
        const: {
          properties: { href: { type: "string", pattern: PAYPAL_STYLE_PATTERN } },
          required: ["href"],
        },
      },
    });

    expect(validate({ id: "charge-1" })).toMatchObject({ valid: true });
    expect(validate({ id: 1 }).valid).toBe(false);
    expect(validate({ id: "charge-1", const: true, href: "not-a-url" })).toMatchObject({
      valid: true,
    });
    expect(validate({ id: "charge-1", const: true }).valid).toBe(false);
    expect(validate({ id: "charge-1", const: true, href: 1 }).valid).toBe(false);
  });

  it("skips output validation for one schema that still cannot be compiled", () => {
    const sink = recordWarnings();
    const compiler = createMcpJsonSchemaValidator();

    expect(compiler.getValidator({ $ref: "#/$defs/missing" })({ href: 1 })).toMatchObject({
      valid: true,
    });
    expect(compiler.getValidator(UNICODE_OUTPUT_SCHEMA)({ label: "A1" }).valid).toBe(false);
    expect(sink.events).toEqual([
      expect.objectContaining({
        level: "warn",
        message:
          "mcp output schema could not be compiled; skipping output validation for that tool",
      }),
    ]);
  });
});

it("releases anonymous output schemas when the SDK drops their validators", () => {
  class OutputSchema {
    readonly type = "object";
  }
  const compiler = createMcpJsonSchemaValidator();
  for (let i = 0; i < 20; i++) compiler.getValidator(new OutputSchema());
  expect(queryObjects(OutputSchema)).toBeLessThanOrEqual(1);
  expect(compiler.getValidator({ type: "object" })(1).valid).toBe(false);
});

it("validates against the refreshed tool output even when its schema ID is unchanged", async () => {
  const outputSchema = {
    $id: "https://example.test/schemas/issue",
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
  };
  const tools = [
    { name: "create", inputSchema: { type: "object" }, outputSchema },
    {
      name: "issue",
      inputSchema: { type: "object" },
      outputSchema: { type: "object", $ref: outputSchema.$id },
    },
  ];
  const session = new McpSession();
  try {
    await session.connectRemote({
      url: "https://mcp.example.test/mcp",
      network: { ...TEST_NETWORK, fetch: fixtureFetch(tools) },
    });
    await session.listTools();
    await expect(session.callTool("issue", { id: 1 })).rejects.toThrow(/output schema/);

    outputSchema.properties.id.type = "number";
    await session.listTools({ refresh: true });
    await expect(session.callTool("issue", { id: 1 })).resolves.toMatchObject({
      structuredContent: { id: 1 },
    });
    await expect(session.callTool("issue", { id: "1" })).rejects.toThrow(/output schema/);
  } finally {
    await session.close();
  }
});

describe("MCP tool discovery with an invalid output pattern", () => {
  it("lists every tool and validates only the schemas that compile", async () => {
    const sink = recordWarnings();
    const session = new McpSession();
    try {
      await session.connectRemote({
        url: "https://mcp.example.test/mcp",
        network: { ...TEST_NETWORK, fetch: fixtureFetch() },
      });

      const listed = await session.listTools();

      expect(listed.tools.map((tool) => tool.name)).toEqual(["checkout", "label"]);
      expect(listed.tools[0]?.outputSchema).toMatchObject({
        properties: { href: { pattern: PAYPAL_STYLE_PATTERN } },
      });
      await expect(
        session.callTool("checkout", { href: "not-a-url", id: "charge-1" }),
      ).resolves.toMatchObject({
        structuredContent: { href: "not-a-url", id: "charge-1" },
      });
      await expect(session.callTool("checkout", { href: "not-a-url", id: 1 })).rejects.toThrow(
        /does not match the tool's output schema/,
      );
      await expect(session.callTool("label", { label: "É" })).resolves.toMatchObject({
        structuredContent: { label: "É" },
      });
      await expect(session.callTool("label", { label: "A1" })).rejects.toThrow(
        /does not match the tool's output schema/,
      );
      expect(sink.events.map((event) => event.message)).toEqual([
        "mcp output schema pattern is invalid under unicode regular expressions; validating without it",
      ]);
    } finally {
      await session.close();
    }
  });

  it("is the SDK default that fails the whole list", async () => {
    const transport = new StreamableHTTPClientTransport(new URL("https://mcp.example.test/mcp"), {
      fetch: fixtureFetch(),
    });
    const client = new Client({ name: "bare", version: "0.1.0" });
    try {
      await client.connect(transport);
      await expect(client.listTools()).rejects.toThrow(/Invalid escape/);
    } finally {
      await client.close();
    }
  });
});

const NON_OBJECT_OUTPUT_TOOLS = [
  {
    name: "search",
    inputSchema: { type: "object" },
    outputSchema: { type: "array", items: { type: "string" } },
  },
  { name: "status", inputSchema: { type: "object" }, outputSchema: { type: "string" } },
  { name: "untyped", inputSchema: { type: "object" }, outputSchema: { properties: {} } },
  {
    name: "issue",
    inputSchema: { type: "object" },
    outputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
];

describe("MCP tool discovery with a non-object output schema", () => {
  it("keeps every tool and drops only the output schemas the SDK rejects", async () => {
    const sink = recordWarnings();
    const session = new McpSession();
    try {
      await session.connectRemote({
        url: "https://mcp.example.test/mcp",
        network: { ...TEST_NETWORK, fetch: fixtureFetch(NON_OBJECT_OUTPUT_TOOLS) },
      });

      const listed = await session.listTools();

      expect(listed.tools.map((tool) => tool.name)).toEqual([
        "search",
        "status",
        "untyped",
        "issue",
      ]);
      expect(listed.tools.slice(0, 3).map((tool) => tool.outputSchema)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(listed.tools[3]?.outputSchema).toMatchObject({ type: "object", required: ["id"] });
      await expect(session.callTool("search", { q: "text" })).resolves.toMatchObject({
        structuredContent: { q: "text" },
      });
      await expect(session.callTool("issue", { id: "1" })).resolves.toMatchObject({
        structuredContent: { id: "1" },
      });
      await expect(session.callTool("issue", { id: 1 })).rejects.toThrow(
        /does not match the tool's output schema/,
      );
      expect(sink.events).toEqual([
        expect.objectContaining({
          level: "warn",
          message: "mcp tool output schema is not an object schema; listing the tool without it",
          tools: ["search", "status", "untyped"],
          toolCount: 3,
        }),
      ]);
    } finally {
      await session.close();
    }
  });

  it("is the SDK default that fails the whole list", async () => {
    const transport = new StreamableHTTPClientTransport(new URL("https://mcp.example.test/mcp"), {
      fetch: fixtureFetch(NON_OBJECT_OUTPUT_TOOLS),
    });
    const client = new Client({ name: "bare", version: "0.1.0" });
    try {
      await client.connect(transport);
      await expect(client.listTools()).rejects.toThrow(/expected \\"object\\"/);
    } finally {
      await client.close();
    }
  });
});

/** Declared by the Search Console MCP `sites_list` tool. Live results use `siteOwner`. */
const SITES_LIST_OUTPUT_SCHEMA: JsonSchemaType = {
  $defs: {
    WmxSite: {
      type: "object",
      properties: {
        permissionLevel: {
          type: "string",
          enum: [
            "SITE_PERMISSION_LEVEL_UNSPECIFIED",
            "SITE_OWNER",
            "SITE_FULL_USER",
            "SITE_RESTRICTED_USER",
            "SITE_UNVERIFIED_USER",
          ],
        },
        siteUrl: { type: "string" },
      },
    },
  },
  type: "object",
  properties: {
    siteEntry: { type: "array", items: { $ref: "#/$defs/WmxSite" } },
  },
};

/** Declared by the Search Console MCP `query` tool. Live results use `byProperty`. */
const SEARCH_QUERY_OUTPUT_SCHEMA: JsonSchemaType = {
  type: "object",
  properties: {
    responseAggregationType: {
      type: "string",
      enum: ["AUTO", "BY_PROPERTY", "BY_PAGE", "BY_NEWS_SHOWCASE_PANEL"],
    },
    rows: { type: "array" },
  },
};

/** Analytics report headers already match this protobuf enum, and must keep matching. */
const METRIC_HEADER_OUTPUT_SCHEMA: JsonSchemaType = {
  type: "object",
  properties: {
    metricHeaders: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          type: {
            type: "string",
            enum: ["METRIC_TYPE_UNSPECIFIED", "TYPE_INTEGER", "TYPE_FLOAT"],
          },
        },
      },
    },
  },
};

describe("MCP output schema JSON enum aliases", () => {
  it("reproduces Search Console results that fail the declared protobuf enums", () => {
    const sites = new AjvJsonSchemaValidator().getValidator(SITES_LIST_OUTPUT_SCHEMA);
    const query = new AjvJsonSchemaValidator().getValidator(SEARCH_QUERY_OUTPUT_SCHEMA);

    expect(
      sites({
        siteEntry: [
          { siteUrl: "https://example.test/", permissionLevel: "siteOwner" },
          { siteUrl: "sc-domain:example.test", permissionLevel: "siteUnverifiedUser" },
        ],
      }).valid,
    ).toBe(false);
    expect(query({ responseAggregationType: "byProperty", rows: [] }).valid).toBe(false);
    expect(query({ responseAggregationType: "byPage", rows: [] }).valid).toBe(false);
  });

  it("accepts JSON enum aliases and still rejects values outside the enum", () => {
    const schema = structuredClone(SITES_LIST_OUTPUT_SCHEMA);
    const validate = createMcpJsonSchemaValidator().getValidator(schema);

    expect(schema).toEqual(SITES_LIST_OUTPUT_SCHEMA);
    expect(
      validate({
        siteEntry: [
          { siteUrl: "https://example.test/", permissionLevel: "siteOwner" },
          { siteUrl: "sc-domain:example.test", permissionLevel: "siteUnverifiedUser" },
        ],
      }),
    ).toMatchObject({ valid: true });
    expect(
      validate({
        siteEntry: [{ siteUrl: "https://example.test/", permissionLevel: "SITE_OWNER" }],
      }),
    ).toMatchObject({ valid: true });
    expect(
      validate({
        siteEntry: [{ siteUrl: "https://example.test/", permissionLevel: "admin" }],
      }).valid,
    ).toBe(false);
    expect(
      validate({
        siteEntry: [{ siteUrl: "https://example.test/", permissionLevel: 1 }],
      }).valid,
    ).toBe(false);
  });

  it("accepts JSON aggregation types from Search Console query results", () => {
    const validate = createMcpJsonSchemaValidator().getValidator(SEARCH_QUERY_OUTPUT_SCHEMA);

    expect(validate({ responseAggregationType: "byProperty", rows: [] })).toMatchObject({
      valid: true,
    });
    expect(validate({ responseAggregationType: "byPage", rows: [] })).toMatchObject({
      valid: true,
    });
    expect(validate({ responseAggregationType: "auto", rows: [] })).toMatchObject({ valid: true });
    expect(validate({ responseAggregationType: "BY_PROPERTY", rows: [] })).toMatchObject({
      valid: true,
    });
    expect(validate({ responseAggregationType: "bySomethingElse", rows: [] }).valid).toBe(false);
    expect(validate({ responseAggregationType: "byProperty", rows: "nope" }).valid).toBe(false);
  });

  it("keeps Analytics protobuf enum values valid", () => {
    const validate = createMcpJsonSchemaValidator().getValidator(METRIC_HEADER_OUTPUT_SCHEMA);

    expect(
      validate({ metricHeaders: [{ name: "activeUsers", type: "TYPE_INTEGER" }] }),
    ).toMatchObject({ valid: true });
    expect(validate({ metricHeaders: [{ name: "activeUsers", type: "INTEGER" }] }).valid).toBe(
      false,
    );
  });

  it("accepts JSON enum aliases after repairing an illegal unicode pattern", () => {
    const schema: JsonSchemaType = {
      type: "object",
      properties: {
        href: { type: "string", pattern: PAYPAL_STYLE_PATTERN },
        permissionLevel: {
          type: "string",
          enum: ["SITE_OWNER", "SITE_UNVERIFIED_USER"],
        },
      },
      required: ["href", "permissionLevel"],
      additionalProperties: false,
    };
    const original = structuredClone(schema);
    const validate = createMcpJsonSchemaValidator().getValidator(schema);

    expect(schema).toEqual(original);
    expect(
      validate({ href: "https://example.test/", permissionLevel: "SITE_OWNER" }),
    ).toMatchObject({ valid: true });
    expect(validate({ href: "not-a-url", permissionLevel: "siteOwner" })).toMatchObject({
      valid: true,
    });
    expect(validate({ href: "https://example.test/", permissionLevel: "admin" }).valid).toBe(false);
    expect(validate({ href: "https://example.test/", permissionLevel: 1 }).valid).toBe(false);
  });
});

describe("MCP tool calls with JSON enum aliases", () => {
  const tools = [
    {
      name: "sites_list",
      inputSchema: { type: "object" },
      outputSchema: SITES_LIST_OUTPUT_SCHEMA,
    },
    {
      name: "query",
      inputSchema: { type: "object" },
      outputSchema: SEARCH_QUERY_OUTPUT_SCHEMA,
    },
    {
      name: "run_report",
      inputSchema: { type: "object" },
      outputSchema: METRIC_HEADER_OUTPUT_SCHEMA,
    },
  ];

  async function callWith(name: string, structuredContent: Record<string, unknown>) {
    const session = new McpSession();
    try {
      await session.connectRemote({
        url: "https://mcp.example.test/mcp",
        network: {
          ...TEST_NETWORK,
          fetch: fixtureFetch(tools, {
            content: [{ type: "text", text: "ok" }],
            structuredContent,
          }),
        },
      });
      await session.listTools();
      return await session.callTool(name);
    } finally {
      await session.close();
    }
  }

  it("returns Search Console site lists and queries to the caller", async () => {
    const sites = {
      siteEntry: [
        { siteUrl: "https://example.test/", permissionLevel: "siteOwner" },
        { siteUrl: "sc-domain:example.test", permissionLevel: "siteUnverifiedUser" },
      ],
    };
    const query = { responseAggregationType: "byProperty", rows: [] };

    await expect(callWith("sites_list", sites)).resolves.toMatchObject({
      structuredContent: sites,
    });
    await expect(callWith("query", query)).resolves.toMatchObject({ structuredContent: query });
    await expect(
      callWith("query", { responseAggregationType: "byPage", rows: [] }),
    ).resolves.toMatchObject({
      structuredContent: { responseAggregationType: "byPage", rows: [] },
    });
  });

  it("still rejects Search Console results that are not enum aliases", async () => {
    await expect(
      callWith("sites_list", {
        siteEntry: [{ siteUrl: "https://example.test/", permissionLevel: "admin" }],
      }),
    ).rejects.toThrow(/does not match the tool's output schema/);
    await expect(
      callWith("query", { responseAggregationType: "bySomethingElse", rows: [] }),
    ).rejects.toThrow(/does not match the tool's output schema/);
  });

  it("still accepts Analytics results that already match the declared enums", async () => {
    const report = { metricHeaders: [{ name: "activeUsers", type: "TYPE_INTEGER" }] };
    await expect(callWith("run_report", report)).resolves.toMatchObject({
      structuredContent: report,
    });
  });
});

describe("MCP tool calls with referenced JSON enum aliases", () => {
  const siteSchema = {
    $id: "https://example.test/schemas/wmx-site",
    type: "object",
    properties: {
      permissionLevel: {
        type: "string",
        enum: ["SITE_OWNER", "SITE_UNVERIFIED_USER"],
      },
      siteUrl: { type: "string" },
    },
  };
  const tools = [
    {
      name: "site",
      inputSchema: { type: "object" },
      outputSchema: siteSchema,
    },
    {
      name: "sites_list",
      inputSchema: { type: "object" },
      outputSchema: {
        type: "object",
        properties: {
          siteEntry: { type: "array", items: { $ref: siteSchema.$id } },
        },
      },
    },
    {
      name: "site_query",
      inputSchema: { type: "object" },
      outputSchema: {
        type: "object",
        properties: {
          responseAggregationType: {
            type: "string",
            enum: ["BY_PROPERTY", "BY_PAGE"],
          },
          site: { $ref: siteSchema.$id },
        },
      },
    },
  ];

  async function callWith(name: string, structuredContent: Record<string, unknown>) {
    const session = new McpSession();
    try {
      await session.connectRemote({
        url: "https://mcp.example.test/mcp",
        network: {
          ...TEST_NETWORK,
          fetch: fixtureFetch(tools, {
            content: [{ type: "text", text: "ok" }],
            structuredContent,
          }),
        },
      });
      await session.listTools();
      return await session.callTool(name);
    } finally {
      await session.close();
    }
  }

  it("accepts JSON enum aliases through a $ref to another listed tool", async () => {
    const listed = {
      siteEntry: [{ siteUrl: "https://example.test/", permissionLevel: "siteOwner" }],
    };
    const declared = {
      siteEntry: [{ siteUrl: "https://example.test/", permissionLevel: "SITE_OWNER" }],
    };

    await expect(callWith("sites_list", listed)).resolves.toMatchObject({
      structuredContent: listed,
    });
    await expect(callWith("sites_list", declared)).resolves.toMatchObject({
      structuredContent: declared,
    });
    await expect(
      callWith("sites_list", {
        siteEntry: [{ siteUrl: "https://example.test/", permissionLevel: "admin" }],
      }),
    ).rejects.toThrow(/does not match the tool's output schema/);
  });

  it("accepts referenced aliases when the tool also declares a local enum", async () => {
    const aliased = {
      responseAggregationType: "byProperty",
      site: { siteUrl: "https://example.test/", permissionLevel: "siteOwner" },
    };

    await expect(callWith("site_query", aliased)).resolves.toMatchObject({
      structuredContent: aliased,
    });
    await expect(
      callWith("site_query", {
        responseAggregationType: "byProperty",
        site: { siteUrl: "https://example.test/", permissionLevel: "admin" },
      }),
    ).rejects.toThrow(/does not match the tool's output schema/);
  });
});

describe("MCP tool results with array structured content", () => {
  async function callWith(result: Record<string, unknown>) {
    const session = new McpSession();
    try {
      await session.connectRemote({
        url: "https://mcp.example.test/mcp",
        network: { ...TEST_NETWORK, fetch: fixtureFetch([], result) },
      });
      return await session.callTool("list_pull_requests");
    } finally {
      await session.close();
    }
  }

  it("returns the array as the server sent it", async () => {
    const result = {
      content: [{ type: "text", text: "2 pull requests" }],
      structuredContent: [{ number: 1 }, { number: 2 }],
    };
    await expect(callWith(result)).resolves.toEqual(result);
  });

  it("still rejects malformed content", async () => {
    await expect(callWith({ content: "text", structuredContent: [] })).rejects.toThrow(
      /expected array/,
    );
  });
});
