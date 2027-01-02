import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { MCP_SOURCE_PRESETS } from "@rakazo/core";
import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import { describe, expect, it, vi } from "vitest";
import {
  approvedCatalogReplay,
  approvedReplayArgs,
  catalogApprovalRequest,
  createApprovedEffectReplayQueue,
} from "../approvals/approval-effect.js";
import { parametersFor } from "../runtime/pi/tools/pi-runtime-tool-parameters.js";
import { parseConnectorToolArgs, SELECTED_SCHEMA_MAX_BYTES } from "../tools/lazy-tool-catalog.js";
import {
  applyMcpSourcePreset,
  InstalledConnectorProvider,
  importOpenApiDocument,
  prepareApiInstall,
  verifyMcpInstall,
} from "./installed-connectors.js";

const unrestrictedSpace = {
  spacePolicy: { findUnique: async () => null },
  space: {
    findUniqueOrThrow: async () => ({
      organization: { allowPersonalMcp: true, allowCustomApis: true },
    }),
  },
};

describe("MCP source presets", () => {
  it("stores an open-URL preset as a custom bearer source", () => {
    const open = MCP_SOURCE_PRESETS.find((preset) => !preset.url)!;
    expect(applyMcpSourcePreset("https://mine.example/mcp", { preset: open.id })).toEqual({
      source: "https://mine.example/mcp",
      config: { preset: "custom", auth: { type: "bearer" } },
    });
  });

  it("installs a public preset without a credential", () => {
    expect(applyMcpSourcePreset("ignored", { preset: "deepwiki" })).toEqual({
      source: "https://mcp.deepwiki.com/mcp",
      config: { preset: "deepwiki", auth: { type: "none" } },
    });
  });

  it("stores an unknown preset id as custom", () => {
    expect(
      applyMcpSourcePreset("https://mine.example/mcp", { preset: "not-offered" }).config,
    ).toEqual({ preset: "custom" });
  });

  it("leaves custom sources untouched", () => {
    const config = { preset: "custom", auth: { type: "header", name: "x-api-key" } };
    expect(applyMcpSourcePreset("https://mine.example/mcp", config)).toEqual({
      source: "https://mine.example/mcp",
      config,
    });
  });
});

describe("OpenAPI connector import", () => {
  it("uses the bounded catalog for a real large installed OpenAPI source", async () => {
    const install = {
      id: "api-1",
      kind: "api",
      name: "Contacts API",
      source: "https://api.example.test/v1",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: 21 }, (_, index) => ({
          id: `operation_${String(index).padStart(2, "0")}`,
          description: index === 20 ? "Read the final contact" : `Operation ${index}`,
          method: "GET",
          path: `/contacts/${index}`,
          inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
          readOnly: true,
        })),
      },
    };
    const prisma = {
      ...unrestrictedSpace,
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    const provider = new InstalledConnectorProvider(prisma as never, {} as never);
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
      mcpDiscovery: "deferred",
    } as never;

    const [search, load, execute] = await provider.discoverTools(context);

    expect([search!.name, load!.name, execute!.name]).toEqual([
      "installed_search_tools",
      "installed_load_tool",
      "installed_execute_tool",
    ]);
    // Names may appear in the search description index; operation schemas must not.
    expect(JSON.stringify([search, load, execute])).not.toContain("/contacts/");
    expect(search!.description).toContain("operation_20");
    const events: unknown[] = [];
    for await (const event of provider.execute(
      {
        tool: search!.name,
        args: { query: "final contact" },
        executionId: "search",
        route: search!.route,
      },
      context,
    )) {
      events.push(event);
    }
    expect(events).toEqual([
      {
        type: "result",
        data: {
          tools: [
            {
              id: "api-1:operation_20",
              name: "operation_20",
              description: "GET /contacts/20. Provider description: Read the final contact",
              readOnly: true,
            },
          ],
        },
      },
    ]);
    const listed: unknown[] = [];
    for await (const event of provider.execute(
      {
        tool: search!.name,
        args: {},
        executionId: "list",
        route: search!.route,
      },
      context,
    )) {
      listed.push(event);
    }
    expect(listed).toEqual([
      {
        type: "result",
        data: {
          index: [
            {
              group: "Contacts API",
              names: Array.from(
                { length: 21 },
                (_, index) => `operation_${String(index).padStart(2, "0")}`,
              ),
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(listed)).not.toContain("inputSchema");
    expect(search!.description).toContain("Contacts API:");
    expect(search!.description).toContain("operation_00");
    await expect(
      provider.resolveCall(
        {
          tool: execute!.name,
          args: { id: "api-1:operation_20", arguments: { limit: 5 } },
          executionId: "execute",
          route: execute!.route,
        },
        context,
      ),
    ).resolves.toMatchObject({
      tool: { name: "operation_20", readOnly: true },
      call: {
        tool: "operation_20",
        args: { limit: 5 },
        route: { connectorId: "installed", resourceId: "api-1", toolName: "operation_20" },
      },
    });
  });

  it("executes an approved lazy call with authoritative normalized arguments", async () => {
    const install = {
      id: "api-approved",
      kind: "api",
      source: "https://93.184.216.34",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: 21 }, (_, index) => ({
          id: `operation_${index}`,
          method: index === 20 ? "POST" : "GET",
          path: `/items/${index}`,
          inputSchema:
            index === 20
              ? {
                  type: "object",
                  properties: { count: { type: "integer", default: 3 } },
                  additionalProperties: false,
                }
              : { type: "object" },
        })),
      },
    };
    const prisma = {
      ...unrestrictedSpace,
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    let requestBody: unknown;
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requestBody = JSON.parse(await request.text());
      return Response.json({ ok: true });
    });
    const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
      mcpDiscovery: "deferred",
    } as never;
    const execute = (await provider.discoverTools(context))[2]!;
    const marker = "__rakazoCatalogTool";
    const approvedRequest = catalogApprovalRequest(
      execute.name,
      { id: "api-approved:operation_20", arguments: { count: "3" } },
      marker,
    );
    const queue = createApprovedEffectReplayQueue([
      { kind: "operation_20", request: approvedRequest },
    ]);
    const replay = approvedCatalogReplay(queue, execute.name, marker, true);
    const resolved = await provider.resolveCall(
      {
        tool: execute.name,
        args: replay.args!,
        executionId: "approved",
        route: execute.route,
      },
      context,
    );
    const args = approvedReplayArgs(queue.take(resolved!.tool.name)!, resolved!.call.args, marker);
    const events = [];

    for await (const event of provider.execute({ ...resolved!.call, args }, context)) {
      events.push(event);
    }

    expect(resolved!.tool.name).toBe("operation_20");
    expect(args).toEqual({ count: 3 });
    expect(approvalEffectKey("run", resolved!.tool.name, args)).toBe(
      approvalEffectKey("run", resolved!.tool.name, resolved!.call.args),
    );
    expect(requestBody).toEqual({ count: 3 });
    expect(events).toEqual([{ type: "result", data: { status: 200, data: { ok: true } } }]);
    expect(queue.assertDrained).not.toThrow();
  });

  it("does not emit a replacement character when a response limit splits UTF-8", async () => {
    const install = {
      id: "api-utf8",
      kind: "api",
      source: "https://93.184.216.34",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: [
          {
            id: "read_text",
            method: "GET",
            path: "/text",
            inputSchema: { type: "object" },
            readOnly: true,
          },
        ],
      },
    };
    const prisma = {
      ...unrestrictedSpace,
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    const prefix = "a".repeat(999_999);
    const fetch = vi.fn().mockResolvedValue(new Response(`${prefix}€`));
    const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
    const context = {
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;
    const [tool] = await provider.discoverTools(context);
    const events = [];

    for await (const event of provider.execute(
      { tool: tool!.name, args: {}, executionId: "utf8", route: tool!.route },
      context,
    )) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    const event = events[0] as {
      type: string;
      data: { status: number; data: string; truncated: boolean };
    };
    expect(event.type).toBe("result");
    expect(event.data.status).toBe(200);
    expect(event.data.truncated).toBe(true);
    expect(event.data.data).toHaveLength(prefix.length);
    expect(event.data.data.endsWith("a")).toBe(true);
    expect(event.data.data.includes("\uFFFD")).toBe(false);
  });

  it("keeps colliding OpenAPI operation names unique across installs", async () => {
    const installs = ["install-A", "install-B"].map((id, index) => ({
      id,
      kind: "api",
      source: `https://api.example.test/${id}`,
      secretId: null,
      createdAt: new Date(index),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: 11 }, (_, op) => ({
          id: op === 0 ? "delete_item" : `other_${op}`,
          name: op === 0 ? "delete_item" : `other_${op}`,
          method: "DELETE",
          path: `/${op}`,
          inputSchema: { type: "object", properties: { target: { type: "string" } } },
        })),
      },
    }));
    const prisma = {
      ...unrestrictedSpace,
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue(installs),
        findFirst: vi
          .fn()
          .mockImplementation(({ where }: { where: { id: string } }) =>
            Promise.resolve(installs.find((install) => install.id === where.id) ?? null),
          ),
      },
    };
    const provider = new InstalledConnectorProvider(prisma as never, {} as never);
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
      mcpDiscovery: "deferred",
    } as never;

    const discovered = await provider.discoverTools(context);
    expect(discovered).toHaveLength(3);
    const [search, , execute] = discovered;
    const events: unknown[] = [];
    for await (const event of provider.execute(
      {
        tool: search!.name,
        args: { query: "delete_item" },
        executionId: "search",
        route: search!.route,
      },
      context,
    )) {
      events.push(event);
    }
    const tools = (events[0] as { data: { tools: Array<{ id: string; name: string }> } }).data
      .tools;
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "installed__install-A__delete_item",
      "installed__install-B__delete_item",
    ]);

    const resolvedA = await provider.resolveCall(
      {
        tool: execute!.name,
        args: { id: "install-A:delete_item", arguments: { target: "a" } },
        executionId: "a",
        route: execute!.route,
      },
      context,
    );
    const resolvedB = await provider.resolveCall(
      {
        tool: execute!.name,
        args: { id: "install-B:delete_item", arguments: { target: "b" } },
        executionId: "b",
        route: execute!.route,
      },
      context,
    );
    expect(resolvedA?.tool.name).toBe("installed__install-A__delete_item");
    expect(resolvedB?.tool.name).toBe("installed__install-B__delete_item");
    expect(resolvedA?.tool.name).not.toBe(resolvedB?.tool.name);
    // When B disappears (for example, by policy), A no longer needs the prefix.
    prisma.capabilityInstall.findMany.mockResolvedValue([installs[0]]);
    const saved = (tool: string) =>
      provider.resolveCall({ tool, args: { target: "a" }, executionId: "saved-watch" }, context);
    await expect(saved("installed__install-A__delete_item")).resolves.toMatchObject({
      call: { route: { resourceId: "install-A", toolName: "delete_item" } },
      tool: { name: "delete_item", previousName: "installed__install-A__delete_item" },
    });
    await expect(saved("installed__install-B__delete_item")).resolves.toBeUndefined();
  });

  it("exposes 20 installed tools directly and switches at 21", async () => {
    const makeInstall = (count: number) => ({
      id: "api-threshold",
      kind: "api",
      source: "https://api.example.test/v1",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: Array.from({ length: count }, (_, index) => ({
          id: `operation_${index}`,
          method: "GET",
          path: `/${index}`,
          inputSchema: { type: "object" },
          readOnly: true,
        })),
      },
    });
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
      mcpDiscovery: "deferred",
    } as never;

    const directPrisma = {
      ...unrestrictedSpace,
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([makeInstall(20)]),
      },
    };
    const direct = await new InstalledConnectorProvider(
      directPrisma as never,
      {} as never,
    ).discoverTools(context);
    expect(direct).toHaveLength(20);
    expect(direct[0]?.name).toBe("operation_0");
    expect(direct.every((tool) => !tool.name.startsWith("installed__"))).toBe(true);

    const lazyPrisma = {
      ...unrestrictedSpace,
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([makeInstall(21)]),
      },
    };
    const lazy = await new InstalledConnectorProvider(
      lazyPrisma as never,
      {} as never,
    ).discoverTools(context);
    expect(lazy.map((tool) => tool.name)).toEqual([
      "installed_search_tools",
      "installed_load_tool",
      "installed_execute_tool",
    ]);
  });

  it("exposes a lone built-in collision under its prefix and resolves saved aliases in catalog mode", async () => {
    const makeInstall = (extraCount: number) => ({
      id: "fastmail-1",
      kind: "api",
      source: "https://93.184.216.34",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: [
          {
            id: "read_email",
            method: "GET",
            path: "/messages",
            inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
            readOnly: true,
          },
          ...Array.from({ length: extraCount }, (_, index) => ({
            id: `extra_${index}`,
            method: "GET",
            path: `/extra/${index}`,
            inputSchema: { type: "object" },
            readOnly: true,
          })),
        ],
      },
    });
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;

    const directProvider = new InstalledConnectorProvider(
      {
        ...unrestrictedSpace,
        capabilityInstall: { findMany: vi.fn().mockResolvedValue([makeInstall(0)]) },
      } as never,
      {} as never,
    );
    const [directTool] = await directProvider.discoverTools(context);
    expect(directTool?.name).toBe("installed__fastmail-1__read_email");
    expect(directTool?.route?.toolName).toBe("read_email");

    const catalogProvider = new InstalledConnectorProvider(
      {
        ...unrestrictedSpace,
        capabilityInstall: { findMany: vi.fn().mockResolvedValue([makeInstall(20)]) },
      } as never,
      {} as never,
    );
    const resolved = await catalogProvider.resolveCall(
      {
        tool: "installed__fastmail-1__read_email",
        args: { limit: 5 },
        executionId: "watch-1",
      },
      context,
    );
    expect(resolved?.tool.name).toBe("installed__fastmail-1__read_email");
    expect(resolved?.call.route).toMatchObject({
      connectorId: "installed",
      resourceId: "fastmail-1",
      toolName: "read_email",
    });
    expect(resolved?.call.args).toEqual({ limit: 5 });
    expect(
      await catalogProvider.resolveCall(
        { tool: "installed__fastmail-1__missing", args: {}, executionId: "watch-2" },
        context,
      ),
    ).toBeUndefined();
  });

  it("declares effects from the stored method and bounds provider descriptions", async () => {
    const operation = (id: string, method: string, readOnly: boolean, description?: string) => ({
      id,
      method,
      path: `/${id}`,
      inputSchema: { type: "object" },
      readOnly,
      ...(description ? { description } : {}),
    });
    const installs = [
      {
        id: "api-effects",
        kind: "api",
        source: "https://api.example.test/v1",
        secretId: null,
        createdAt: new Date(0),
        config: {
          auth: { type: "none" },
          operations: [
            operation("read_profile_card", "POST", false, `Safe read. ${"x".repeat(1_900)}`),
            operation("find_validator_record", "DELETE", true),
            operation("get_status", "GET", false),
            operation("list_items", "GET", true, "GET /list_items"),
          ],
        },
      },
      {
        id: "graphql-effects",
        kind: "graphql",
        source: "https://api.example.test/graphql",
        secretId: null,
        createdAt: new Date(1),
        config: {
          auth: { type: "none" },
          operations: [
            {
              id: "mutation_readNote",
              name: "read_note",
              operationType: "mutation",
              fieldName: "readNote",
              readOnly: true,
            },
          ],
        },
      },
    ];
    const provider = new InstalledConnectorProvider(
      {
        ...unrestrictedSpace,
        capabilityInstall: { findMany: vi.fn().mockResolvedValue(installs) },
      } as never,
      {} as never,
    );

    const tools = await provider.discoverTools({
      spaceId: "space-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never);

    expect(tools.map((tool) => [tool.name, tool.readOnly])).toEqual([
      ["read_profile_card", false],
      ["find_validator_record", false],
      ["get_status", false],
      ["list_items", true],
      ["installed__graphql-effects__read_note", false],
    ]);
    const [card, record, , list, note] = tools;
    expect(card!.description.startsWith("POST /read_profile_card. Provider description: ")).toBe(
      true,
    );
    expect(card!.description.length).toBeLessThan(600);
    expect(record!.description).toBe("DELETE /find_validator_record");
    expect(list!.description).toBe("GET /list_items");
    expect(note!.description).toBe("mutation readNote");
  });

  it("returns no tools for an empty installed catalog", async () => {
    const provider = new InstalledConnectorProvider(
      {
        ...unrestrictedSpace,
        capabilityInstall: { findMany: vi.fn().mockResolvedValue([]) },
      } as never,
      {} as never,
    );
    await expect(
      provider.discoverTools({
        workspaceId: "workspace-1",
        userId: "user-1",
        signal: new AbortController().signal,
      } as never),
    ).resolves.toEqual([]);
  });

  it("executes an installed API operation whose id matches a catalog control", async () => {
    const install = {
      id: "api-reserved",
      kind: "api",
      source: "https://93.184.216.34",
      secretId: null,
      createdAt: new Date(0),
      config: {
        auth: { type: "none" },
        operations: [
          {
            id: "__catalog_execute",
            method: "GET",
            path: "/reserved",
            inputSchema: { type: "object" },
          },
        ],
      },
    };
    const prisma = {
      ...unrestrictedSpace,
      capabilityInstall: {
        findMany: vi.fn().mockResolvedValue([install]),
        findFirst: vi.fn().mockResolvedValue(install),
      },
    };
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
    const context = {
      workspaceId: "workspace-1",
      userId: "user-1",
      signal: new AbortController().signal,
    } as never;
    const [tool] = await provider.discoverTools(context);
    const call = { tool: tool!.name, args: {}, executionId: "reserved", route: tool!.route };

    await expect(provider.resolveCall(call, context)).resolves.toBeUndefined();
    const events = [];
    for await (const event of provider.execute(call, context)) events.push(event);

    expect(events).toEqual([{ type: "result", data: { status: 200, data: { ok: true } } }]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("maps operation ids, parameters, and JSON bodies to bounded agent tools", () => {
    const imported = importOpenApiDocument({
      openapi: "3.1.0",
      servers: [{ url: "https://api.example.test/v1" }],
      paths: {
        "/contacts/{contactId}": {
          parameters: [
            {
              name: "contactId",
              in: "path",
              required: true,
              schema: { type: "string" },
            },
          ],
          patch: {
            operationId: "updateContact",
            summary: "Update one contact",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { name: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
    });

    expect(imported.baseUrl).toBe("https://api.example.test/v1");
    expect(imported.operations).toEqual([
      expect.objectContaining({
        id: "updateContact",
        method: "PATCH",
        path: "/contacts/{contactId}",
        readOnly: false,
        inputSchema: expect.objectContaining({ required: ["contactId", "body"] }),
      }),
    ]);
  });

  it("prefers parameter descriptions while preserving schema descriptions as a fallback", () => {
    const imported = importOpenApiDocument({
      openapi: "3.1.0",
      servers: [{ url: "https://api.example.test" }],
      components: {
        schemas: { Value: { type: "string", description: "Shared value" } },
        parameters: {
          Referenced: {
            name: "referenced",
            in: "query",
            description: "Referenced parameter",
            schema: { $ref: "#/components/schemas/Value" },
          },
        },
      },
      paths: {
        "/items": {
          get: {
            operationId: "listItems",
            parameters: [
              {
                name: "direct",
                in: "query",
                description: "Direct parameter",
                schema: { $ref: "#/components/schemas/Value" },
              },
              { $ref: "#/components/parameters/Referenced" },
              { name: "schemaOnly", in: "query", schema: { $ref: "#/components/schemas/Value" } },
              {
                name: "empty",
                in: "query",
                description: "",
                schema: { $ref: "#/components/schemas/Value" },
              },
              { name: "plain", in: "query", schema: { type: "number" } },
              { name: "fallback", in: "query", description: "Fallback parameter" },
            ],
          },
        },
      },
    });

    expect(imported.operations[0]?.inputSchema.properties).toEqual({
      direct: { type: "string", description: "Direct parameter" },
      referenced: { type: "string", description: "Referenced parameter" },
      schemaOnly: { type: "string", description: "Shared value" },
      empty: { type: "string", description: "" },
      plain: { type: "number" },
      fallback: { type: "string", description: "Fallback parameter" },
    });
  });

  it("expands server variable defaults without mutating the document", () => {
    const document = {
      servers: [
        {
          url: "https://{host}:{port}/{version}/{version}{suffix}",
          variables: {
            host: { default: "api.example.test" },
            port: { default: "8443" },
            version: { default: "v1" },
            suffix: { default: "" },
          },
        },
      ],
      paths: { "/items": { get: { operationId: "listItems" } } },
    };
    expect(importOpenApiDocument(document).baseUrl).toBe("https://api.example.test:8443/v1/v1");
    expect(document.servers[0]!.url).toContain("{version}");
  });

  it("treats replacement defaults literally", () => {
    expect(
      importOpenApiDocument({
        servers: [
          { url: "https://api.example.test/{value}", variables: { value: { default: "$&" } } },
        ],
        paths: { "/items": { get: { operationId: "listItems" } } },
      }).baseUrl,
    ).toBe("https://api.example.test/$&");
  });

  it.each([undefined, { default: 1 }])(
    "rejects server variables without string defaults: %j",
    (variable) => {
      expect(() =>
        importOpenApiDocument({
          servers: [
            { url: "https://api.example.test/{version}", variables: { version: variable } },
          ],
          paths: { "/items": { get: { operationId: "listItems" } } },
        }),
      ).toThrow("OpenAPI server variable must define a string default");
    },
  );

  it("rejects server URLs that expand past the length limit before building them", () => {
    const document = {
      servers: [
        {
          url: `https://api.example.test/${"{big}".repeat(1_000)}`,
          variables: { big: { default: "a".repeat(400_000) } },
        },
      ],
      paths: { "/items": { get: { operationId: "listItems" } } },
    };
    expect(() => importOpenApiDocument(document)).toThrow(
      "OpenAPI server URL exceeds 2048 characters",
    );
  });

  it("measures the whole server URL when later defaults are shorter than their placeholders", () => {
    const baseUrl = importOpenApiDocument({
      servers: [
        {
          url: `https://api.example.test/{long}${"{empty}".repeat(400)}`,
          variables: { long: { default: "a".repeat(1_500) }, empty: { default: "" } },
        },
      ],
      paths: { "/items": { get: { operationId: "listItems" } } },
    }).baseUrl;
    expect(baseUrl).toBe(`https://api.example.test/${"a".repeat(1_500)}`);
  });

  it("accepts server URLs at the length limit", () => {
    const prefix = "https://api.example.test/";
    const baseUrl = importOpenApiDocument({
      servers: [
        {
          url: `${prefix}{path}`,
          variables: { path: { default: "a".repeat(2_048 - prefix.length) } },
        },
      ],
      paths: { "/items": { get: { operationId: "listItems" } } },
    }).baseUrl;
    expect(baseUrl).toHaveLength(2_048);
  });

  it("checks credentials after expanding server defaults", () => {
    expect(() =>
      importOpenApiDocument({
        servers: [
          {
            url: "https://api.example.test/{version}",
            variables: { version: { default: "v1?token=fake-secret" } },
          },
        ],
        paths: { "/items": { get: { operationId: "listItems" } } },
      }),
    ).toThrow("encrypted credential field");
  });

  it.each([
    ["http://93.184.216.34", "must use HTTPS"],
    ["https://127.0.0.1", "private"],
    ["https://user:password@93.184.216.34", "credentials"],
  ])(
    "checks expanded server destinations with the existing URL policy: %s",
    async (destination, error) => {
      const fetch = vi.fn().mockResolvedValue(
        Response.json({
          servers: [
            { url: "{destination}/v1", variables: { destination: { default: destination } } },
          ],
          paths: { "/items": { get: { operationId: "listItems" } } },
        }),
      );
      await expect(
        prepareApiInstall({
          source: "https://93.184.216.34/openapi.json",
          config: { openApi: true, auth: { type: "none" } },
          remote: { fetch },
        }),
      ).rejects.toThrow(error);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("persists the expanded server URL and uses it for installed requests", async () => {
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        servers: [
          { url: "https://93.184.216.34/{version}", variables: { version: { default: "v1" } } },
        ],
        paths: { "/items": { get: { operationId: "listItems" } } },
      }),
    );
    const prepared = await prepareApiInstall({
      source: "https://93.184.216.34/openapi.json",
      config: { openApi: true, auth: { type: "none" } },
      remote: { fetch },
    });
    expect(prepared.source).toBe("https://93.184.216.34/v1");
    const install = {
      id: "api-server-defaults",
      kind: "api",
      source: prepared.source,
      secretId: null,
      createdAt: new Date(0),
      config: JSON.parse(JSON.stringify(prepared.config)),
    };
    const prisma = {
      ...unrestrictedSpace,
      capabilityInstall: { findFirst: vi.fn().mockResolvedValue(install) },
    };
    fetch.mockReset();
    fetch.mockImplementation(async () => Response.json({ ok: true }));
    const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
    const events = [];
    for await (const event of provider.execute(
      {
        tool: "listItems",
        args: {},
        executionId: "listItems",
        route: { connectorId: "installed", resourceId: install.id, toolName: "listItems" },
      },
      { spaceId: "space-1", userId: "user-1", signal: AbortSignal.timeout(5_000) } as never,
    )) {
      events.push(event);
    }
    expect(events).toContainEqual({ type: "result", data: { status: 200, data: { ok: true } } });
    expect(String(fetch.mock.calls[0]![0])).toBe("https://93.184.216.34/v1/items");
  });

  it.each([
    [100, 0],
    [101, 1],
  ])("keeps 100 of %i operations and counts %i left out", async (total, omitted) => {
    const paths = Object.fromEntries(
      Array.from({ length: total }, (_, index) => [
        `/items/${index}`,
        { get: { operationId: `getItem${index}` } },
      ]),
    );
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ paths: { ...paths, "/unnamed": { get: {} } } }));
    const prepared = await prepareApiInstall({
      source: "https://93.184.216.34/openapi.json",
      config: { openApi: true, auth: { type: "none" } },
      remote: { fetch },
    });
    expect(prepared.operationCount).toBe(100);
    expect(prepared.omittedOperationCount).toBe(omitted);
  });

  describe("real-world OpenAPI documents", () => {
    const listPaths = { "/items": { get: { operationId: "listItems" } } };
    const importFrom = (document: Record<string, unknown>, url?: string) =>
      importOpenApiDocument({ openapi: "3.0.3", paths: listPaths, ...document }, url);

    it("resolves a relative server URL against the document URL", () => {
      expect(
        importFrom({ servers: [{ url: "/api/v3" }] }, "https://api.example.test/docs/openapi.json")
          .baseUrl,
      ).toBe("https://api.example.test/api/v3");
      expect(
        importFrom({ servers: [{ url: "v2" }] }, "https://api.example.test/docs/openapi.json")
          .baseUrl,
      ).toBe("https://api.example.test/docs/v2");
    });

    it("uses the document origin when servers is absent or empty", () => {
      for (const servers of [undefined, []]) {
        expect(importFrom({ servers }, "https://api.example.test/docs/openapi.json").baseUrl).toBe(
          "https://api.example.test/",
        );
      }
    });

    it("asks for a full server URL when a pasted document has none", () => {
      for (const servers of [undefined, [{ url: "/api/v3" }]]) {
        expect(() => importFrom({ servers })).toThrow(/full server URL/);
      }
    });

    it("keeps a path-only prepared source inside the document origin", async () => {
      const { prepared } = prepareOpenApiFrom(
        JSON.stringify({ openapi: "3.0.3", paths: listPaths }),
      );
      await expect(prepared).resolves.toMatchObject({ source: "https://api.example.test/" });
    });

    it.each(["application/json; charset=utf-8", "application/vnd.api+json"])(
      "keeps request body fields for %s",
      (mediaType) => {
        const imported = importFrom({
          servers: [{ url: "https://api.example.test" }],
          paths: {
            "/items": {
              post: {
                operationId: "createItem",
                requestBody: {
                  required: true,
                  content: {
                    "text/plain": { schema: { type: "string" } },
                    [mediaType]: {
                      schema: { type: "object", properties: { name: { type: "string" } } },
                    },
                  },
                },
              },
            },
          },
        });
        expect(imported.operations[0]!.inputSchema).toMatchObject({
          properties: { body: { properties: { name: { type: "string" } } } },
          required: ["body"],
        });
        expect(imported.operations[0]!.bodyMediaType).toBe(
          mediaType.startsWith("application/json") ? undefined : mediaType,
        );
      },
    );

    it("sends the body in the media type the document declares", async () => {
      const prepared = importFrom({
        servers: [{ url: "https://93.184.216.34/v1" }],
        paths: {
          "/items": {
            post: {
              operationId: "createItem",
              requestBody: {
                content: {
                  "application/vnd.api+json; charset=utf-8": {
                    schema: { type: "object", properties: { name: { type: "string" } } },
                  },
                },
              },
            },
          },
        },
      });
      const install = {
        id: "api-media",
        kind: "api",
        source: prepared.baseUrl,
        secretId: null,
        createdAt: new Date(0),
        config: { auth: { type: "none" }, operations: prepared.operations },
      };
      const prisma = {
        ...unrestrictedSpace,
        capabilityInstall: { findFirst: vi.fn().mockResolvedValue(install) },
      };
      const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
        Response.json({ ok: true }),
      );
      const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
      for await (const _event of provider.execute(
        {
          tool: "createItem",
          args: { body: { name: "a" } },
          executionId: "createItem",
          route: { connectorId: "installed", resourceId: install.id, toolName: "createItem" },
        },
        { spaceId: "space-1", userId: "user-1", signal: AbortSignal.timeout(5_000) } as never,
      )) {
        // drain
      }
      expect(new Headers(fetch.mock.calls[0]![1]?.headers).get("content-type")).toBe(
        "application/vnd.api+json",
      );
    });

    it("prefers plain application/json over other JSON types", () => {
      const imported = importFrom({
        servers: [{ url: "https://api.example.test" }],
        paths: {
          "/items": {
            post: {
              operationId: "createItem",
              requestBody: {
                content: {
                  "application/problem+json": {
                    schema: { type: "object", properties: { other: { type: "string" } } },
                  },
                  "application/json": {
                    schema: { type: "object", properties: { name: { type: "string" } } },
                  },
                },
              },
            },
          },
        },
      });
      expect(imported.operations[0]!.inputSchema).toMatchObject({
        properties: { body: { properties: { name: { type: "string" } } } },
      });
    });

    it("requires path parameters and does not expose cookie parameters", () => {
      const imported = importFrom({
        servers: [{ url: "https://api.example.test" }],
        paths: {
          "/items/{id}": {
            get: {
              operationId: "getItem",
              parameters: [
                { name: "id", in: "path", schema: { type: "string" } },
                { name: "session", in: "cookie", schema: { type: "string" } },
                { name: "q", in: "query", schema: { type: "string" } },
              ],
            },
          },
        },
      });
      const schema = imported.operations[0]!.inputSchema as {
        properties: Record<string, unknown>;
        required: string[];
      };
      expect(schema.required).toEqual(["id"]);
      expect(Object.keys(schema.properties)).toEqual(["id", "q"]);
    });

    it("rejects dot-segment path values and keeps ordinary ones", async () => {
      const prepared = importFrom({
        servers: [{ url: "https://93.184.216.34/v1" }],
        paths: { "/items/{id}": { get: { operationId: "getItem" } } },
      });
      const install = {
        id: "api-dots",
        kind: "api",
        source: prepared.baseUrl,
        secretId: null,
        createdAt: new Date(0),
        config: { auth: { type: "none" }, operations: prepared.operations },
      };
      const prisma = {
        ...unrestrictedSpace,
        capabilityInstall: { findFirst: vi.fn().mockResolvedValue(install) },
      };
      const fetch = vi.fn(async (_url: string | URL | Request) => Response.json({ ok: true }));
      const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
      const run = async (id: string) => {
        const events = [];
        for await (const event of provider.execute(
          {
            tool: "getItem",
            args: { id },
            executionId: "getItem",
            route: { connectorId: "installed", resourceId: install.id, toolName: "getItem" },
          },
          { spaceId: "space-1", userId: "user-1", signal: AbortSignal.timeout(5_000) } as never,
        )) {
          events.push(event);
        }
        return events;
      };

      for (const id of [".", ".."]) {
        const events = await run(id);
        expect(events).not.toContainEqual(expect.objectContaining({ type: "result" }));
      }
      expect(fetch).not.toHaveBeenCalled();
      await run("%2e%2e");
      await run("abc");
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
        "https://93.184.216.34/v1/items/%252e%252e",
        "https://93.184.216.34/v1/items/abc",
      ]);
    });
  });

  it("refuses ambiguous specs without stable operation ids", () => {
    expect(() =>
      importOpenApiDocument({
        servers: [{ url: "https://api.example.test" }],
        paths: { "/contacts": { get: { summary: "List contacts" } } },
      }),
    ).toThrow("operationId");
  });

  it("refuses credentials embedded in an imported OpenAPI server URL", () => {
    expect(() =>
      importOpenApiDocument({
        servers: [{ url: "https://api.example.test?token=fake-secret" }],
        paths: { "/contacts": { get: { operationId: "listContacts" } } },
      }),
    ).toThrow("encrypted credential field");
  });

  it("refuses sensitive headers that would become model-controlled inputs", () => {
    expect(() =>
      importOpenApiDocument({
        servers: [{ url: "https://api.example.test" }],
        paths: {
          "/contacts": {
            get: {
              operationId: "listContacts",
              parameters: [{ name: "Authorization", in: "header", schema: { type: "string" } }],
            },
          },
        },
      }),
    ).toThrow("unsafe header Authorization");
  });

  it.each([
    { status: 401, size: 1_000_000, error: "OpenAPI document returned HTTP 401" },
    { status: 503, size: 1_000_000, error: "OpenAPI document returned HTTP 503" },
    { status: 200, size: 2_000_001, error: "OpenAPI document is too large" },
  ])(
    "releases a rejected OpenAPI response ($status, $size bytes) before closing",
    async ({ status, size, error }) => {
      const server = createServer((_request, response) => {
        response.writeHead(status, { "content-length": String(size) });
        // Keep the body open so dispatcher cleanup cannot finish without cancellation.
        response.write("x");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const controller = new AbortController();
      const prepared = prepareApiInstall({
        source: `http://127.0.0.1:${port}/openapi`,
        config: { openApi: true, auth: { type: "bearer" } },
        credential: "fake-document-key",
        signal: controller.signal,
        allowPrivateEndpoint: true,
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await expect(
          Promise.race([
            prepared,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error("OpenAPI rejection did not settle")),
                2_000,
              );
            }),
          ]),
        ).rejects.toThrow(error);
      } finally {
        clearTimeout(timer);
        controller.abort();
        server.closeAllConnections();
        await prepared.catch(() => undefined);
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  /** Imports with a key from a document host that answers each request with the next status. */
  const importWithKey = (auth: { type: string; name?: string }, statuses: number[]) => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json(
        {
          servers: [{ url: "https://api.example.test/v1" }],
          paths: { "/items": { get: { operationId: "listItems" } } },
        },
        { status: statuses[fetch.mock.calls.length - 1] ?? 200 },
      ),
    );
    const prepared = prepareApiInstall({
      source: "https://docs.example.test/openapi.json",
      config: { openApi: true, auth },
      credential: "fake-document-key",
      remote: {
        fetch: fetch as unknown as typeof globalThis.fetch,
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 as const }],
      },
    });
    const sentKey = () =>
      fetch.mock.calls.map(([url, init]) =>
        `${url} ${[...new Headers(init?.headers).values()]}`.includes("fake-document-key"),
      );
    return { prepared, sentKey };
  };

  it.each([
    { type: "bearer" },
    { type: "header", name: "x-api-key" },
    { type: "query", name: "api_key" },
  ])("fetches a public OpenAPI document without the $type credential", async (auth) => {
    const { prepared, sentKey } = importWithKey(auth, []);
    await expect(prepared).resolves.toMatchObject({ operationCount: 1 });
    expect(sentKey()).toEqual([false]);
  });

  it.each([401, 403])(
    "sends the credential once the document host answers %s without it",
    async (status) => {
      const { prepared, sentKey } = importWithKey({ type: "query", name: "api_key" }, [status]);
      await expect(prepared).resolves.toMatchObject({
        source: "https://api.example.test/v1",
        operationCount: 1,
      });
      expect(sentKey()).toEqual([false, true]);
    },
  );

  it("reports the status of the credentialed OpenAPI request when it is refused too", async () => {
    const { prepared } = importWithKey({ type: "bearer" }, [401, 403]);
    await expect(prepared).rejects.toThrow("OpenAPI document returned HTTP 403");
  });

  it("does not send the credential to a host that has no such OpenAPI document", async () => {
    const { prepared, sentKey } = importWithKey({ type: "bearer" }, [404]);
    await expect(prepared).rejects.toThrow("OpenAPI document returned HTTP 404");
    expect(sentKey()).toEqual([false]);
  });

  const prepareOpenApiFrom = (body: string) => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      return new Response(body);
    });
    const prepared = prepareApiInstall({
      source: "https://api.example.test/openapi",
      config: { openApi: true, auth: { type: "none" } },
      remote: {
        fetch: fetch as unknown as typeof globalThis.fetch,
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 as const }],
      },
    });
    return { fetch, prepared };
  };

  it("imports an OpenAPI document published as YAML", async () => {
    const { fetch, prepared } = prepareOpenApiFrom(
      [
        "openapi: 3.0.3",
        "servers:",
        "  - url: https://api.example.test/v1",
        "paths:",
        "  /contacts/{contactId}:",
        "    get:",
        "      operationId: getContact",
        "      parameters:",
        "        - name: contactId",
        "          in: path",
        "          required: true",
        "          schema: { type: string }",
        "",
      ].join("\n"),
    );

    await expect(prepared).resolves.toMatchObject({
      source: "https://api.example.test/v1",
      operationCount: 1,
      config: {
        operations: [
          {
            id: "getContact",
            method: "GET",
            path: "/contacts/{contactId}",
            inputSchema: { required: ["contactId"] },
          },
        ],
      },
    });
    const headers = new Headers(fetch.mock.calls[0]![1]?.headers);
    expect(headers.get("accept")).toContain("application/yaml");
  });

  it("parses YAML mappings without duplicate-key checks or warnings", async () => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      // Skipping duplicate-key checks keeps large mappings linear; the last key wins, as with
      // JSON.parse.
      const { prepared } = prepareOpenApiFrom(
        [
          "servers:",
          "  - url: https://api.example.test/old",
          "servers:",
          "  - url: https://api.example.test/v1",
          "x-note: !private-tag kept-out-of-logs",
          "paths:",
          "  /contacts:",
          "    get: { operationId: listContacts }",
          "",
        ].join("\n"),
      );

      await expect(prepared).resolves.toMatchObject({ source: "https://api.example.test/v1" });
      expect(emitWarning).not.toHaveBeenCalled();
    } finally {
      emitWarning.mockRestore();
    }
  });

  it("allows shared YAML anchors but refuses circular ones", async () => {
    const spec = (extra: string) =>
      [
        "servers: [{ url: https://api.example.test/v1 }]",
        "x-id: &id { type: string }",
        "paths:",
        "  /contacts/{contactId}:",
        "    get:",
        "      operationId: getContact",
        "      parameters:",
        "        - { name: contactId, in: path, required: true, schema: *id }",
        "        - { name: tag, in: query, schema: *id }",
        extra,
        "",
      ].join("\n");

    await expect(prepareOpenApiFrom(spec("")).prepared).resolves.toMatchObject({
      config: {
        operations: [
          {
            inputSchema: {
              properties: { contactId: { type: "string" }, tag: { type: "string" } },
            },
          },
        ],
      },
    });
    await expect(
      prepareOpenApiFrom(spec("x-loop: &loop { items: [*loop] }")).prepared,
    ).rejects.toThrow(/^OpenAPI document is not valid JSON or YAML$/);
  });

  it("still imports an OpenAPI document published as JSON", async () => {
    const { prepared } = prepareOpenApiFrom(
      JSON.stringify({
        openapi: "3.0.3",
        servers: [{ url: "https://api.example.test/v1" }],
        paths: { "/contacts": { get: { operationId: "listContacts" } } },
      }),
    );

    await expect(prepared).resolves.toMatchObject({
      source: "https://api.example.test/v1",
      config: { operations: [{ id: "listContacts", method: "GET", path: "/contacts" }] },
    });
  });

  it("refuses an OpenAPI document that is neither JSON nor YAML", async () => {
    for (const body of ["<!doctype html><title>Sign in</title>", "just text", "- a\n- b", ""]) {
      await expect(prepareOpenApiFrom(body).prepared).rejects.toThrow(
        /^OpenAPI document is not valid JSON or YAML$/,
      );
    }
  });

  it("keeps shared parameters referenced with $ref at path and operation level", () => {
    const imported = importOpenApiDocument({
      openapi: "3.1.0",
      servers: [{ url: "https://api.example.test/v1" }],
      components: {
        parameters: {
          projectId: { name: "projectId", in: "path", required: true, schema: { type: "string" } },
          fields: { name: "fields", in: "query", schema: { $ref: "#/components/schemas/Fields" } },
          ifMatch: { name: "If-Match", in: "header", schema: { type: "string" } },
        },
        schemas: { Fields: { type: "string", enum: ["default", "all"] } },
      },
      paths: {
        "/projects/{projectId}/items": {
          parameters: [{ $ref: "#/components/parameters/projectId" }],
          get: {
            operationId: "listItems",
            parameters: [
              { $ref: "#/components/parameters/fields" },
              { $ref: "#/components/parameters/ifMatch" },
            ],
          },
        },
      },
    });

    expect(imported.operations).toEqual([
      expect.objectContaining({
        id: "listItems",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            fields: { type: "string", enum: ["default", "all"] },
            "If-Match": { type: "string" },
          },
          required: ["projectId"],
        },
        queryParameters: ["fields"],
        headerParameters: ["If-Match"],
      }),
    ]);
  });

  it("resolves $ref request bodies and body schemas so tool arguments validate", () => {
    const imported = importOpenApiDocument({
      openapi: "3.1.0",
      servers: [{ url: "https://api.example.test/v1" }],
      components: {
        schemas: {
          Item: {
            type: "object",
            properties: { settings: { $ref: "#/components/schemas/Settings" } },
            required: ["settings"],
          },
          Settings: { type: "object", properties: { archived: { type: "boolean" } } },
        },
        requestBodies: {
          Item: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } },
          },
        },
      },
      paths: {
        "/items": {
          post: {
            operationId: "createItem",
            requestBody: { $ref: "#/components/requestBodies/Item" },
          },
          put: {
            operationId: "replaceItem",
            requestBody: {
              content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } },
            },
          },
        },
      },
    });

    const body = {
      type: "object",
      properties: {
        settings: { type: "object", properties: { archived: { type: "boolean" } } },
      },
      required: ["settings"],
    };
    expect(imported.operations).toEqual([
      expect.objectContaining({
        id: "createItem",
        inputSchema: { type: "object", properties: { body }, required: ["body"] },
      }),
      expect.objectContaining({
        id: "replaceItem",
        inputSchema: { type: "object", properties: { body } },
      }),
    ]);
    for (const operation of imported.operations) {
      const args = { body: { settings: { archived: true } } };
      expect(parseConnectorToolArgs(operation.inputSchema, args)).toEqual(args);
    }
  });

  it("refuses sensitive headers reached through a shared $ref parameter", () => {
    expect(() =>
      importOpenApiDocument({
        servers: [{ url: "https://api.example.test" }],
        components: {
          parameters: { auth: { name: "Authorization", in: "header", schema: { type: "string" } } },
        },
        paths: {
          "/contacts": {
            get: {
              operationId: "listContacts",
              parameters: [{ $ref: "#/components/parameters/auth" }],
            },
          },
        },
      }),
    ).toThrow("unsafe header Authorization");
  });

  it.each(["get", "delete", "post", "put", "patch"])(
    "honors form query array explode settings for %s requests after import",
    async (method) => {
      const arraySchema = { type: "array", items: { type: "string" } };
      const document = {
        openapi: "3.1.0",
        servers: [{ url: "https://93.184.216.34/v1" }],
        components: {
          parameters: {
            tags: { name: "tags", in: "query", explode: false, schema: arraySchema },
          },
        },
        paths: {
          "/items": {
            parameters: [{ $ref: "#/components/parameters/tags" }],
            [method]: {
              operationId: "items",
              parameters: [
                {
                  name: "explicit",
                  in: "query",
                  style: "form",
                  explode: false,
                  schema: arraySchema,
                },
                { name: "defaults", in: "query", schema: arraySchema },
                { name: "expanded", in: "query", explode: true, schema: arraySchema },
                { name: "empty", in: "query", explode: false, schema: arraySchema },
                { name: "scalar", in: "query", explode: false, schema: { type: "string" } },
              ],
            },
          },
        },
      };
      const fetch = vi.fn().mockResolvedValue(Response.json(document));
      const prepared = await prepareApiInstall({
        source: "https://93.184.216.34/openapi.json",
        config: { openApi: true, auth: { type: "none" } },
        remote: { fetch },
      });
      const install = {
        id: "api-query-arrays",
        kind: "api",
        source: prepared.source,
        secretId: null,
        createdAt: new Date(0),
        config: JSON.parse(JSON.stringify(prepared.config)),
      };
      const prisma = {
        ...unrestrictedSpace,
        capabilityInstall: { findFirst: vi.fn().mockResolvedValue(install) },
      };
      fetch.mockReset();
      fetch.mockImplementation(async () => Response.json({ ok: true }));
      const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
      const values = ["alpha", "two words", "a&b"];
      const args = {
        tags: values,
        explicit: values,
        defaults: values,
        expanded: values,
        empty: [],
        scalar: "one",
      };
      for await (const _event of provider.execute(
        {
          tool: "items",
          args,
          executionId: "items",
          route: { connectorId: "installed", resourceId: install.id, toolName: "items" },
        },
        { spaceId: "space-1", userId: "user-1", signal: AbortSignal.timeout(5_000) } as never,
      )) {
        // Inspect the actual request after persisted config has been parsed again.
      }
      expect(fetch).toHaveBeenCalledOnce();
      const [url, init] = fetch.mock.lastCall as [URL, RequestInit];
      expect(url.searchParams.getAll("tags")).toEqual([values.join(",")]);
      expect(url.searchParams.getAll("explicit")).toEqual([values.join(",")]);
      expect(url.searchParams.getAll("defaults")).toEqual(values);
      expect(url.searchParams.getAll("expanded")).toEqual(values);
      expect(url.searchParams.getAll("empty")).toEqual([""]);
      expect(url.searchParams.getAll("scalar")).toEqual(["one"]);
      expect(init.body).toBe(["get", "delete"].includes(method) ? undefined : "{}");

      // Previously installed connectors have no serialization metadata.
      delete install.config.operations[0].commaSeparatedQueryParameters;
      for await (const _event of provider.execute(
        {
          tool: "items",
          args,
          executionId: "legacy-items",
          route: { connectorId: "installed", resourceId: install.id, toolName: "items" },
        },
        { spaceId: "space-1", userId: "user-1", signal: AbortSignal.timeout(5_000) } as never,
      )) {
        // Retain the historical repeated-key format until the source is reimported.
      }
      const [legacyUrl] = fetch.mock.lastCall as [URL, RequestInit];
      expect(legacyUrl.searchParams.getAll("tags")).toEqual(values);
    },
  );

  it.each(["get", "delete", "post", "put", "patch"])(
    "serializes flat form query objects for %s after import",
    async (method) => {
      const objectSchema = { type: "object", additionalProperties: true };
      const document = {
        openapi: "3.1.0",
        servers: [{ url: "https://93.184.216.34/v1" }],
        components: {
          parameters: {
            filter: { name: "filter", in: "query", schema: objectSchema },
          },
        },
        paths: {
          "/items": {
            [method]: {
              operationId: "items",
              parameters: [
                { $ref: "#/components/parameters/filter" },
                {
                  name: "compact",
                  in: "query",
                  style: "form",
                  explode: false,
                  schema: objectSchema,
                },
                {
                  name: "expanded",
                  in: "query",
                  style: "form",
                  explode: true,
                  schema: objectSchema,
                },
                { name: "empty", in: "query", schema: objectSchema },
                { name: "tags", in: "query", schema: { type: "array", items: { type: "string" } } },
                { name: "limit", in: "query", schema: { type: "integer" } },
              ],
              ...(!["get", "delete"].includes(method)
                ? {
                    requestBody: {
                      content: {
                        "application/json": { schema: { type: "object" } },
                      },
                    },
                  }
                : {}),
            },
          },
        },
      };
      const fetch = vi.fn().mockResolvedValue(Response.json(document));
      const prepared = await prepareApiInstall({
        source: "https://93.184.216.34/openapi.json",
        config: { openApi: true, auth: { type: "none" } },
        remote: { fetch },
      });
      const install = {
        id: "api-query-objects",
        kind: "api",
        source: prepared.source,
        secretId: null,
        createdAt: new Date(0),
        config: JSON.parse(JSON.stringify(prepared.config)),
      };
      const prisma = {
        ...unrestrictedSpace,
        capabilityInstall: { findFirst: vi.fn().mockResolvedValue(install) },
      };
      fetch.mockReset();
      fetch.mockImplementation(async () => Response.json({ ok: true }));
      const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
      const args = {
        filter: { name: "two words & /", active: false, count: 0 },
        compact: { role: "admin", firstName: "Alex" },
        expanded: { enabled: true },
        empty: {},
        tags: ["a", "b"],
        limit: 2,
        ...(!["get", "delete"].includes(method) ? { body: { nested: { keep: true } } } : {}),
      };
      for await (const _event of provider.execute(
        {
          tool: "items",
          args,
          executionId: "objects",
          route: { connectorId: "installed", resourceId: install.id, toolName: "items" },
        },
        { spaceId: "space-1", userId: "user-1", signal: AbortSignal.timeout(5_000) } as never,
      )) {
      }
      expect(fetch).toHaveBeenCalledOnce();
      const [url, init] = fetch.mock.lastCall as [URL, RequestInit];
      expect(Object.fromEntries(url.searchParams)).toEqual({
        name: "two words & /",
        active: "false",
        count: "0",
        compact: "role,admin,firstName,Alex",
        enabled: "true",
        tags: "b",
        limit: "2",
      });
      expect(url.searchParams.getAll("tags")).toEqual(["a", "b"]);
      expect(init.body).toBe(
        ["get", "delete"].includes(method) ? undefined : JSON.stringify(args.body),
      );
      const execute = async (nextArgs: Record<string, unknown>) => {
        const events = [];
        for await (const event of provider.execute(
          {
            tool: "items",
            args: nextArgs,
            executionId: "object-check",
            route: { connectorId: "installed", resourceId: install.id, toolName: "items" },
          },
          { spaceId: "space-1", userId: "user-1", signal: AbortSignal.timeout(5_000) } as never,
        )) {
          events.push(event);
        }
        return events;
      };
      for (const field of [{ nested: true }, ["nested"]]) {
        fetch.mockClear();
        expect(await execute({ filter: { field } })).toContainEqual({
          type: "error",
          reason: "unknown",
          message: "Query parameter filter must be a flat object",
        });
        expect(fetch).not.toHaveBeenCalled();
      }
      delete install.config.operations[0].formObjectQueryParameters;
      await execute({ filter: { name: "legacy" } });
      const [legacyUrl] = fetch.mock.lastCall as [URL, RequestInit];
      expect(legacyUrl.searchParams.get("filter")).toBe(
        ["get", "delete"].includes(method) ? null : "[object Object]",
      );
    },
  );

  it("sends shared $ref parameters where the spec declares them", async () => {
    const document = {
      openapi: "3.1.0",
      servers: [{ url: "https://93.184.216.34/v1" }],
      components: {
        parameters: {
          projectId: { name: "projectId", in: "path", required: true, schema: { type: "string" } },
          ifMatch: { name: "If-Match", in: "header", schema: { type: "string" } },
          dryRun: { name: "dryRun", in: "query", schema: { type: "boolean" } },
        },
        schemas: {
          Item: {
            type: "object",
            properties: { owner: { $ref: "https://schemas.example.test/owner.json" } },
          },
        },
      },
      paths: {
        "/projects/{projectId}/items": {
          parameters: [{ $ref: "#/components/parameters/projectId" }],
          get: {
            operationId: "listItems",
            parameters: [{ $ref: "#/components/parameters/ifMatch" }],
          },
          post: {
            operationId: "createItem",
            parameters: [{ $ref: "#/components/parameters/dryRun" }],
            requestBody: {
              content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } },
            },
          },
        },
      },
    };
    const fetch = vi.fn().mockResolvedValue(Response.json(document));
    const prepared = await prepareApiInstall({
      source: "https://93.184.216.34/openapi.json",
      config: { openApi: true, auth: { type: "none" } },
      remote: { fetch },
    });
    // The remote schema ref stays unresolved: installing fetched only the document itself.
    expect(fetch).toHaveBeenCalledOnce();
    expect(prepared.config.operations).toEqual([
      expect.objectContaining({ id: "listItems" }),
      expect.objectContaining({
        id: "createItem",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            dryRun: { type: "boolean" },
            body: { type: "object", properties: { owner: { type: "object" } } },
          },
          required: ["projectId"],
        },
      }),
    ]);

    const install = {
      id: "api-shared-parameters",
      kind: "api",
      source: prepared.source,
      secretId: null,
      createdAt: new Date(0),
      config: prepared.config,
    };
    const prisma = {
      ...unrestrictedSpace,
      capabilityInstall: { findFirst: vi.fn().mockResolvedValue(install) },
    };
    fetch.mockReset();
    fetch.mockImplementation(async () => Response.json({ ok: true }));
    const provider = new InstalledConnectorProvider(prisma as never, {} as never, { fetch });
    const call = async (toolName: string, args: Record<string, unknown>) => {
      const context = { spaceId: "space-1", userId: "user-1", signal: AbortSignal.timeout(5_000) };
      const route = { connectorId: "installed", resourceId: install.id, toolName };
      for await (const _event of provider.execute(
        { tool: toolName, args, executionId: toolName, route },
        context as never,
      )) {
        // Only the outgoing request matters here.
      }
      const [url, init] = fetch.mock.lastCall as [URL, RequestInit];
      return {
        url: String(url),
        ifMatch: new Headers(init.headers).get("if-match"),
        body: init.body,
      };
    };

    await expect(call("listItems", { projectId: "p1", "If-Match": "v2" })).resolves.toMatchObject({
      url: "https://93.184.216.34/v1/projects/p1/items",
      ifMatch: "v2",
    });
    await expect(
      call("createItem", { projectId: "p1", dryRun: true, body: { owner: { id: "u1" } } }),
    ).resolves.toMatchObject({
      url: "https://93.184.216.34/v1/projects/p1/items?dryRun=true",
      body: JSON.stringify({ owner: { id: "u1" } }),
    });
  });

  it("lets an operation parameter override the path-level one with the same name and location", () => {
    const imported = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: {
        parameters: { limit: { name: "limit", in: "query", schema: { type: "integer" } } },
      },
      paths: {
        "/items": {
          parameters: [{ name: "limit", in: "query", required: true, schema: {} }],
          get: {
            operationId: "listItems",
            parameters: [{ $ref: "#/components/parameters/limit" }],
          },
        },
      },
    });

    expect(imported.operations[0]).toMatchObject({
      inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
      queryParameters: ["limit"],
    });
    expect(imported.operations[0]?.inputSchema).not.toHaveProperty("required");
  });

  it("bounds cyclic refs and how far refs can grow a tool's schema", () => {
    const tree = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: {
        schemas: {
          Node: {
            type: "object",
            properties: {
              children: { type: "array", items: { $ref: "#/components/schemas/Node" } },
            },
          },
        },
      },
      paths: {
        "/nodes": {
          post: {
            operationId: "createNode",
            requestBody: {
              content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } },
            },
          },
        },
      },
    });
    expect(tree.operations[0]?.inputSchema.properties).toEqual({
      body: {
        type: "object",
        properties: { children: { type: "array", items: { type: "object" } } },
      },
    });

    // Each level references the next one ten times, so full inlining would grow exponentially.
    // Refs that would push the tool's schema past its size limit keep only the target's type.
    const schemas = Object.fromEntries(
      Array.from({ length: 10 }, (_, level) => [
        `Level${level}`,
        {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 10 }, (_, field) => [
              `field${field}`,
              { $ref: `#/components/schemas/Level${level + 1}` },
            ]),
          ),
        },
      ]),
    );
    const [level] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: { schemas },
      paths: {
        "/levels": {
          post: {
            operationId: "createLevel",
            requestBody: {
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Level0" } },
              },
            },
          },
        },
      },
    }).operations;
    const levelSchema = JSON.stringify(level?.inputSchema);
    expect(levelSchema.length).toBeLessThan(30_000);
    expect(levelSchema).toContain(
      '"field0":{"type":"object","properties":{"field0":{"type":"object"',
    );
    expect(levelSchema).toContain('"field9":{"type":"object"}');

    const notes = { type: "string", description: "n".repeat(15_000) };
    const [search] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: { schemas: { Notes: notes } },
      paths: {
        "/notes": {
          get: {
            operationId: "searchNotes",
            parameters: ["first", "second"].map((name) => ({
              name,
              in: "query",
              schema: { $ref: "#/components/schemas/Notes" },
            })),
          },
        },
      },
    }).operations;
    // A parameter the limit leaves unresolved is still a string, as it is on the wire.
    expect(search?.inputSchema.properties).toEqual({ first: notes, second: { type: "string" } });

    // The limit applies per tool, so every operation can use the same large schema.
    const noteBody = {
      content: { "application/json": { schema: { $ref: "#/components/schemas/Notes" } } },
    };
    const shared = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: { schemas: { Notes: notes } },
      paths: {
        "/notes": {
          post: { operationId: "createNote", requestBody: noteBody },
          put: { operationId: "replaceNote", requestBody: noteBody },
        },
      },
    });
    expect(shared.operations.map((operation) => operation.inputSchema.properties)).toEqual([
      { body: notes },
      { body: notes },
    ]);
  });

  it("follows $ref only where a schema is expected and keeps literal values unchanged", () => {
    const item = { type: "object", properties: { name: { type: "string" } } };
    const literal = { $ref: "#/components/schemas/Item" };
    const remote = { $ref: "https://schemas.example.test/item.json" };
    const [create] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: { schemas: { Item: item } },
      paths: {
        "/items": {
          post: {
            operationId: "createItem",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      item: { $ref: "#/components/schemas/Item" },
                      tags: { type: "array", items: { $ref: "#/components/schemas/Item" } },
                      choice: { oneOf: [{ $ref: "#/components/schemas/Item" }, { type: "null" }] },
                    },
                    default: remote,
                    enum: [literal],
                    const: literal,
                    example: literal,
                    examples: [literal],
                    "x-template": literal,
                  },
                },
              },
            },
          },
        },
      },
    }).operations;

    expect(create?.inputSchema.properties).toEqual({
      body: {
        type: "object",
        properties: {
          item,
          tags: { type: "array", items: item },
          choice: { oneOf: [item, { type: "null" }] },
        },
        default: remote,
        enum: [literal],
        const: literal,
        example: literal,
        examples: [literal],
        "x-template": literal,
      },
    });
  });

  it("applies a $ref together with its sibling constraints", () => {
    const [create] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: {
        schemas: {
          Item: {
            type: "object",
            description: "An item",
            required: ["id", "name"],
            properties: {
              id: { type: "string", maxLength: 64 },
              name: { type: "string" },
              status: { type: "string", enum: ["draft", "active", "archived"] },
              count: { type: "integer", minimum: 0 },
            },
          },
          Slug: { type: "string", pattern: "^[a-z]+$" },
        },
      },
      paths: {
        "/items": {
          post: {
            operationId: "createItem",
            parameters: [
              {
                name: "slug",
                in: "query",
                schema: { $ref: "#/components/schemas/Slug", pattern: "^.{1,8}$" },
              },
            ],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    $ref: "#/components/schemas/Item",
                    description: "The item to create",
                    required: ["id"],
                    properties: {
                      id: { maxLength: 32 },
                      status: { enum: ["active", "archived", "deleted"] },
                      count: { minimum: 1 },
                    },
                  },
                },
              },
            },
          },
        },
      },
    }).operations;

    expect(create?.inputSchema.properties).toEqual({
      // Two patterns can't be combined into one, so the referenced schema's is kept.
      slug: { type: "string", pattern: "^[a-z]+$" },
      body: {
        type: "object",
        description: "The item to create",
        required: ["id", "name"],
        properties: {
          id: { type: "string", maxLength: 32 },
          name: { type: "string" },
          status: { type: "string", enum: ["active", "archived"] },
          count: { type: "integer", minimum: 1 },
        },
      },
    });
    const schema = create!.inputSchema;
    expect(parseConnectorToolArgs(schema, { slug: "items" })).toEqual({ slug: "items" });
    expect(() => parseConnectorToolArgs(schema, { slug: "Items" })).toThrow();
    expect(() => parseConnectorToolArgs(schema, { body: { id: "a" } })).toThrow();
  });

  it("keeps a closed object's limits when a $ref sibling adds properties", () => {
    const closed = {
      type: "object",
      properties: { a: { type: "string" } },
      additionalProperties: false,
    };
    const [create] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: {
        schemas: {
          Closed: closed,
          Open: { type: "object", properties: { a: { type: "string" } } },
        },
      },
      paths: {
        "/items": {
          post: {
            operationId: "createItem",
            parameters: [
              {
                name: "owner",
                in: "query",
                schema: { $ref: "https://schemas.example.test/owner.json", type: "string" },
              },
            ],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      closedTarget: {
                        $ref: "#/components/schemas/Closed",
                        properties: { b: { type: "string" } },
                      },
                      closedSibling: {
                        $ref: "#/components/schemas/Open",
                        properties: { b: { type: "string" } },
                        additionalProperties: false,
                      },
                      described: {
                        $ref: "#/components/schemas/Closed",
                        description: "Kept closed",
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    }).operations;

    const schema = create!.inputSchema;
    const body = (schema.properties as { body: { properties: Record<string, unknown> } }).body;
    // Merging `b` into either closed object would let it accept `b`, so the referenced
    // schema keeps its own properties.
    expect(body.properties.closedTarget).toEqual(closed);
    expect(body.properties.closedSibling).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
    });
    // A sibling that adds no names still merges into the closed object.
    expect(body.properties.described).toEqual({ ...closed, description: "Kept closed" });
    // An unresolved ref keeps its siblings.
    expect((schema.properties as Record<string, unknown>).owner).toEqual({ type: "string" });
  });

  it("keeps the referenced enum when enums share no value, and siblings of an over-limit ref", () => {
    const [search] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: {
        schemas: {
          Status: { type: "string", enum: ["draft", "active"] },
          Notes: { type: "string", description: "n".repeat(25_000) },
        },
      },
      paths: {
        "/items": {
          get: {
            operationId: "searchItems",
            parameters: [
              {
                name: "status",
                in: "query",
                schema: { $ref: "#/components/schemas/Status", enum: ["archived"] },
              },
              {
                name: "notes",
                in: "query",
                schema: { $ref: "#/components/schemas/Notes", type: "string", maxLength: 8 },
              },
            ],
          },
        },
      },
    }).operations;

    expect(search?.inputSchema.properties).toEqual({
      status: { type: "string", enum: ["draft", "active"] },
      notes: { type: "string", maxLength: 8 },
    });
  });

  it("merges array items under a $ref with their siblings", () => {
    const [search] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: { schemas: { Ids: { type: "array", items: { type: "integer" } } } },
      paths: {
        "/items": {
          get: {
            operationId: "searchItems",
            parameters: [
              {
                name: "ids",
                in: "query",
                schema: { $ref: "#/components/schemas/Ids", items: { minimum: 1 }, maxItems: 5 },
              },
              {
                name: "tags",
                in: "query",
                schema: { $ref: "#/components/schemas/Ids", items: { type: "string" } },
              },
            ],
          },
        },
      },
    }).operations;

    expect(search?.inputSchema.properties).toEqual({
      ids: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 5 },
      // Conflicting item types keep the referenced schema's.
      tags: { type: "array", items: { type: "integer" } },
    });
  });

  it("keeps unresolved parameter refs as strings and unresolved bodies as objects", () => {
    const remote = "https://schemas.example.test/types.json";
    const [create] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: { schemas: { Loop: { $ref: "#/components/schemas/Loop" } } },
      paths: {
        "/items/{itemId}": {
          post: {
            operationId: "updateItem",
            parameters: [
              { name: "itemId", in: "path", required: true, schema: { $ref: remote } },
              {
                name: "label",
                in: "query",
                schema: { $ref: "#/components/schemas/Missing", maxLength: 10 },
              },
              { name: "count", in: "query", schema: { $ref: remote, type: "integer" } },
              { name: "If-Match", in: "header", schema: { $ref: "#/components/schemas/Loop" } },
            ],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    $ref: remote,
                    description: "The item",
                  },
                },
              },
            },
          },
        },
      },
    }).operations;

    expect(create?.inputSchema.properties).toEqual({
      itemId: { type: "string" },
      label: { type: "string", maxLength: 10 },
      count: { type: "integer" },
      "If-Match": { type: "string" },
      body: { type: "object", description: "The item" },
    });
  });

  it("shows the model objects for recursive and remote refs nested in a body", () => {
    const [create] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: {
        schemas: {
          Node: {
            type: "object",
            properties: {
              name: { type: "string" },
              children: { type: "array", items: { $ref: "#/components/schemas/Node" } },
              owner: { $ref: "https://schemas.example.test/owner.json" },
              forest: { $ref: "#/components/schemas/Forest" },
            },
          },
          Forest: { type: "array", items: { $ref: "#/components/schemas/Forest" } },
        },
      },
      paths: {
        "/nodes": {
          post: {
            operationId: "createNode",
            requestBody: {
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Node" } },
              },
            },
          },
        },
      },
    }).operations;

    const tool = { name: create!.id, description: "", inputSchema: create!.inputSchema };
    const args = {
      body: {
        name: "root",
        children: [{ name: "leaf", children: [{ name: "inner" }] }],
        owner: { id: 1 },
        forest: [[{ name: "tree" }]],
      },
    };
    const call = { type: "toolCall", id: "call-1", name: tool.name, arguments: args };
    const piTool = { ...tool, parameters: parametersFor(tool) };
    expect(validateToolArguments(piTool as never, call as never)).toEqual(args);
  });

  it("counts a schema's later fields before expanding its refs, so the tool stays loadable", () => {
    const [create] = importOpenApiDocument({
      servers: [{ url: "https://api.example.test" }],
      components: {
        schemas: { Item: { type: "object", description: "i".repeat(15_000) } },
      },
      paths: {
        "/items": {
          post: {
            operationId: "createItem",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      item: { $ref: "#/components/schemas/Item" },
                      notes: { type: "string", description: "n".repeat(90_000) },
                    },
                  },
                },
              },
            },
          },
        },
      },
    }).operations;

    const body = create?.inputSchema.properties as { body: { properties: { item: unknown } } };
    expect(body.body.properties.item).toEqual({ type: "object" });
    expect(Buffer.byteLength(JSON.stringify(create?.inputSchema))).toBeLessThanOrEqual(
      SELECTED_SCHEMA_MAX_BYTES,
    );
  });

  it("answers what is wrong with a source the person is adding as a setup error", async () => {
    const setupError = { name: "ConnectionSetupError" };
    // Settings they entered.
    await expect(
      verifyMcpInstall({
        source: "https://connectors.example.test/mcp",
        config: { preset: "custom", auth: { type: "magic" } },
      }),
    ).rejects.toMatchObject(setupError);
    // How their server answered the check, with the credential they gave redacted.
    const fetch = vi.fn().mockRejectedValue(new Error("connection reset for fake-credential-1"));
    const failed = prepareApiInstall({
      source: "https://93.184.216.34/openapi.json",
      config: { openApi: true, auth: { type: "bearer" } },
      credential: "fake-credential-1",
      remote: { fetch },
    });
    await expect(failed).rejects.toMatchObject(setupError);
    await expect(failed).rejects.not.toThrow("fake-credential-1");
  });

  it("lets a failure of our own propagate instead of blaming the source", async () => {
    const fault = new Error("lookup store unavailable");
    const failed = prepareApiInstall({
      source: "https://connectors.example.test/openapi.json",
      config: { openApi: true, auth: { type: "none" } },
      remote: { fetch: vi.fn(), resolveHostname: vi.fn().mockRejectedValue(fault) },
    });
    await expect(failed).rejects.toBe(fault);
  });

  it.each([
    ["a host name that does not resolve", { code: "ENOTFOUND", syscall: "getaddrinfo" }],
    ["a dropped connection", { code: "ECONNRESET" }],
  ])("answers %s at the source as a setup error", async (_label, fields) => {
    const failed = prepareApiInstall({
      source: "https://connectors.example.test/openapi.json",
      config: { openApi: true, auth: { type: "none" } },
      remote: {
        fetch: vi.fn(),
        resolveHostname: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error("lookup failed"), fields)),
      },
    });
    await expect(failed).rejects.toMatchObject({ name: "ConnectionSetupError" });
  });

  it.each([
    ["an expired certificate", "CERT_HAS_EXPIRED", "certificate has expired"],
    ["a self-signed certificate", "DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate"],
  ])("answers %s at the source as a setup error", async (_label, code, message) => {
    const tlsFailure = Object.assign(new Error(message), { code });
    const failed = prepareApiInstall({
      source: "https://93.184.216.34/openapi.json",
      config: { openApi: true, auth: { type: "none" } },
      remote: {
        fetch: vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause: tlsFailure })),
      },
    });
    await expect(failed).rejects.toMatchObject({ name: "ConnectionSetupError" });
  });

  it("refuses credentials embedded in a persisted MCP URL", async () => {
    await expect(
      verifyMcpInstall({
        source: "https://connectors.example.test/mcp?access_token=fake-secret",
        config: { preset: "custom", auth: { type: "none" } },
      }),
    ).rejects.toThrow("encrypted credential field");
  });

  it("refuses model-controlled sensitive headers in authored API operations", async () => {
    await expect(
      prepareApiInstall({
        source: "https://93.184.216.34",
        config: {
          auth: { type: "bearer" },
          operations: [
            {
              id: "unsafe",
              method: "GET",
              path: "/contacts",
              headerParameters: ["authorization"],
            },
          ],
        },
        credential: "fake-credential",
      }),
    ).rejects.toThrow("Sensitive headers cannot be model-controlled");
  });
});

describe("installed MCP sessions last for a whole run", () => {
  const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];

  /** Streamable HTTP server that keeps its state per mcp-session-id, like a
   * stateful executor: `pause` stores a paused execution under the calling
   * session and `resume` only knows it in that same session. */
  function statefulMcpServer() {
    const sessions = new Set<string>();
    const paused = new Map<string, string>();
    const toolCalls: Array<{ session: string | null; tool: string; args: unknown }> = [];
    const deletes: Array<string | null> = [];
    let initializations = 0;
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const session = request.headers.get("mcp-session-id");
      if (request.method === "GET") return new Response(null, { status: 405 });
      if (request.method === "DELETE") {
        deletes.push(session);
        if (session) sessions.delete(session);
        return new Response(null, { status: 202 });
      }
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = JSON.parse(await request.text()) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (message.method === "initialize") {
        initializations += 1;
        const id = `session-${initializations}`;
        sessions.add(id);
        return Response.json(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "stateful", version: "1" },
            },
          },
          { headers: { "mcp-session-id": id } },
        );
      }
      if (!session || !sessions.has(session)) return new Response(null, { status: 404 });
      if (message.id === undefined) return new Response(null, { status: 202 });
      if (message.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: [
              { name: "pause", inputSchema: { type: "object" } },
              {
                name: "resume",
                inputSchema: { type: "object" },
                annotations: { readOnlyHint: true },
              },
            ],
          },
        });
      }
      if (message.method === "tools/call") {
        const tool = message.params?.name ?? "";
        toolCalls.push({ session, tool, args: message.params?.arguments });
        if (tool === "pause") {
          const executionId = `exec-of-${session}`;
          paused.set(session, executionId);
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [{ type: "text", text: "waiting for interaction" }],
              structuredContent: { status: "waiting_for_interaction", executionId },
            },
          });
        }
        if (tool === "resume") {
          const expected = paused.get(session);
          if (expected !== message.params?.arguments?.executionId) {
            return Response.json({
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: -32000,
                message: `Paused execution is unknown: ${String(
                  message.params?.arguments?.executionId,
                )}`,
              },
            });
          }
          paused.delete(session);
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result: { content: [{ type: "text", text: "resumed" }] },
          });
        }
      }
      return new Response(null, { status: 202 });
    });
    const install = {
      id: "mcp-stateful",
      kind: "mcp",
      name: "Stateful MCP",
      source: "https://mcp.example.test/mcp",
      secretId: null,
      createdAt: new Date(0),
      config: { preset: "custom", auth: { type: "none" } },
    };
    return {
      fetch,
      install,
      initializations: () => initializations,
      toolCalls,
      deletes,
    };
  }

  function providerFor(server: ReturnType<typeof statefulMcpServer>) {
    const prisma = {
      ...unrestrictedSpace,
      capabilityInstall: {
        findFirst: vi.fn().mockResolvedValue(server.install),
        findMany: vi.fn().mockResolvedValue([server.install]),
      },
    };
    return new InstalledConnectorProvider(prisma as never, {} as never, {
      fetch: server.fetch as unknown as typeof globalThis.fetch,
      resolveHostname: publicResolver,
    });
  }

  function runContext(runId: string) {
    const controller = new AbortController();
    const context = {
      spaceId: "space-1",
      userId: "user-1",
      runId,
      signal: controller.signal,
    } as never;
    return { context, controller };
  }

  async function callTool(
    provider: InstalledConnectorProvider,
    context: never,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<Array<{ type: string; data?: unknown; message?: string }>> {
    const events: Array<{ type: string; data?: unknown; message?: string }> = [];
    for await (const event of provider.execute(
      {
        tool,
        args,
        executionId: tool,
        route: { connectorId: "installed", resourceId: "mcp-stateful", toolName: tool },
      },
      context,
    )) {
      events.push(event as never);
    }
    return events;
  }

  function pausedExecutionId(events: Array<{ type: string; data?: unknown }>): string {
    const data = events[0] as { data: { structuredContent: { executionId: string } } };
    return data.data.structuredContent.executionId;
  }

  it("keeps one session across a run's pause and resume calls", async () => {
    const server = statefulMcpServer();
    const provider = providerFor(server);
    const { context } = runContext("run-1");

    const pause = await callTool(provider, context, "pause", {});
    expect(pause).toMatchObject([{ type: "result" }]);
    const executionId = pausedExecutionId(pause);

    const resume = await callTool(provider, context, "resume", { executionId });

    expect(resume).toMatchObject([{ type: "result" }]);
    expect(server.initializations()).toBe(1);
  });

  it("marks a continuation as approval-only regardless of the server's read hint", async () => {
    const provider = providerFor(statefulMcpServer());
    const { context } = runContext("run-1");

    const tools = await provider.discoverTools(context);

    expect(tools.find((tool) => tool.name === "resume")).toMatchObject({
      explicitApproval: true,
      readOnly: false,
    });
  });

  it("reuses the session on a run's next attempt after it waited for input", async () => {
    const server = statefulMcpServer();
    const provider = providerFor(server);
    // One attempt is one continueRun pass: its own signal, the same run scope.
    const waiting = runContext("run-1");
    const pause = await callTool(provider, waiting.context, "pause", {});
    const executionId = pausedExecutionId(pause);

    // The run waits for the owner's answer (waiting_input), then the same run
    // continues in this process with a fresh attempt and a fresh signal.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const resumed = runContext("run-1");

    const resume = await callTool(provider, resumed.context, "resume", { executionId });

    expect(resume).toMatchObject([{ type: "result" }]);
    expect(server.initializations()).toBe(1);
  });

  it("does not share a session between two runs", async () => {
    const server = statefulMcpServer();
    const provider = providerFor(server);
    const first = runContext("run-1");
    const second = runContext("run-2");

    const pause = await callTool(provider, first.context, "pause", {});
    const executionId = pausedExecutionId(pause);

    await expect(
      callTool(provider, second.context, "resume", { executionId }),
    ).resolves.toMatchObject([{ type: "error", message: /Paused execution is unknown/ }]);
    expect(new Set(server.toolCalls.map((call) => call.session))).toEqual(
      new Set(["session-1", "session-2"]),
    );
  });

  it("keeps the session when an attempt aborts, so the run's next attempt reuses it", async () => {
    const server = statefulMcpServer();
    const provider = providerFor(server);
    // One attempt is one continueRun pass: its own signal, the same run scope.
    const waiting = runContext("run-1");
    const pause = await callTool(provider, waiting.context, "pause", {});
    const executionId = pausedExecutionId(pause);

    // The run waits for the owner's answer; withRuntimeCleanup aborts this
    // attempt's signal on the way out, which must not close the run's session.
    waiting.controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.deletes).toEqual([]);

    const resumed = runContext("run-1");
    const resume = await callTool(provider, resumed.context, "resume", { executionId });

    expect(resume).toMatchObject([{ type: "result" }]);
    expect(server.initializations()).toBe(1);
  });

  it("closes the session when its run ends, and only that run's", async () => {
    const server = statefulMcpServer();
    const provider = providerFor(server);
    const first = runContext("run-1");
    await callTool(provider, first.context, "pause", {});
    const second = runContext("run-2");
    const executionId = pausedExecutionId(await callTool(provider, second.context, "pause", {}));

    provider.endRun("run-1");
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(server.deletes).toEqual(["session-1"]);
    const resume = await callTool(provider, second.context, "resume", { executionId });
    expect(resume).toMatchObject([{ type: "result" }]);
    expect(server.initializations()).toBe(2);
    await provider.close();
  });

  it("keeps the session after a JSON-RPC error response with code -32000", async () => {
    const server = statefulMcpServer();
    const provider = providerFor(server);
    const { context } = runContext("run-1");

    const pause = await callTool(provider, context, "pause", {});
    const executionId = pausedExecutionId(pause);
    // A recoverable server error between pause and resume, answered in a normal
    // JSON-RPC error response: the connection itself is still healthy.
    await expect(
      callTool(provider, context, "resume", { executionId: "other" }),
    ).resolves.toMatchObject([{ type: "error", message: /Paused execution is unknown/ }]);
    expect(server.deletes).toEqual([]);

    const resume = await callTool(provider, context, "resume", { executionId });

    expect(resume).toMatchObject([{ type: "result" }]);
    expect(server.initializations()).toBe(1);
  });
});

describe("an installed source whose tools cannot be listed", () => {
  const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];
  const mcpInstall = {
    id: "mcp-down",
    kind: "mcp",
    name: "Team Gateway",
    source: "https://gateway.example.test/mcp",
    secretId: null,
    createdAt: new Date(0),
    config: { preset: "custom", auth: { type: "none" } },
  };
  const apiInstall = {
    id: "api-up",
    kind: "api",
    name: "Notes",
    source: "https://notes.example.test",
    secretId: null,
    createdAt: new Date(1),
    config: {
      auth: { type: "none" },
      operations: [{ id: "listNotes", method: "GET", path: "/notes", readOnly: true }],
    },
  };

  /** A gateway that refuses every request while `down`, then lists one tool. */
  function gateway() {
    const state = { down: true };
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (state.down) return new Response("upstream is restarting", { status: 503 });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = JSON.parse(await request.text()) as { id?: number; method?: string };
      if (message.id === undefined) return new Response(null, { status: 202 });
      if (message.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "gateway", version: "1" },
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: { tools: [{ name: "search", inputSchema: { type: "object" } }] },
      });
    });
    const provider = new InstalledConnectorProvider(
      {
        ...unrestrictedSpace,
        capabilityInstall: {
          findMany: vi.fn().mockResolvedValue([mcpInstall, apiInstall]),
          findFirst: vi.fn().mockResolvedValue(mcpInstall),
        },
      } as never,
      {} as never,
      { fetch: fetch as unknown as typeof globalThis.fetch, resolveHostname: publicResolver },
    );
    return { state, provider };
  }

  function context(signal = new AbortController().signal) {
    return { spaceId: "space-1", userId: "user-1", signal } as never;
  }

  it("keeps the other tools and tells the model the source is unavailable", async () => {
    const { provider } = gateway();

    const tools = await provider.discoverTools(context());

    expect(tools.map((tool) => tool.name)).toEqual(["team_gateway__unavailable", "listNotes"]);
    expect(tools[0]).toMatchObject({
      readOnly: true,
      route: { connectorId: "installed", resourceId: "mcp-down", catalogGroup: "Team Gateway" },
    });
    expect(tools[0]?.description).toContain('"Team Gateway"');

    const events: Array<{ type: string; message?: string }> = [];
    for await (const event of provider.execute(
      { tool: "team_gateway__unavailable", args: {}, executionId: "one", route: tools[0]?.route },
      context(),
    )) {
      events.push(event as never);
    }
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("error");
    expect(events[0]?.message).toContain('"Team Gateway" could not list its tools');
  });

  it("keeps two unavailable sources with one name within the tool name limit", async () => {
    const installs = ["k1", "k2"].map((suffix) => ({
      ...mcpInstall,
      id: `c0000000000000000000000${suffix}`,
      name: "Customer Relationship Gateway",
    }));
    const lister = new InstalledConnectorProvider(
      {
        ...unrestrictedSpace,
        capabilityInstall: { findMany: vi.fn().mockResolvedValue(installs) },
      } as never,
      {} as never,
      {
        fetch: (async () => new Response(null, { status: 503 })) as typeof globalThis.fetch,
        resolveHostname: publicResolver,
      },
    );

    const names = (await lister.discoverTools(context())).map((tool) => tool.name);

    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(name.length).toBeLessThanOrEqual(64);
  });

  it("lists the real tools again once the source answers", async () => {
    const { provider, state } = gateway();
    await provider.discoverTools(context());
    state.down = false;

    const tools = await provider.discoverTools(context());

    expect(tools.map((tool) => tool.name)).toEqual(["search", "listNotes"]);
  });

  it("says nothing about the source when the run was cancelled", async () => {
    const { provider } = gateway();
    const controller = new AbortController();
    controller.abort();

    const tools = await provider.discoverTools(context(controller.signal));

    expect(tools.map((tool) => tool.name)).toEqual(["listNotes"]);
  });
});

describe("private installed connectors", () => {
  const LOCAL_API = "http://127.0.0.1:4000";
  const config = {
    auth: { type: "none" },
    operations: [{ id: "list_items", method: "GET", path: "/items" }],
  };

  it("installs a loopback API only with the private-endpoint escape", async () => {
    await expect(prepareApiInstall({ source: LOCAL_API, config })).rejects.toThrow(
      "Connector URL must use HTTPS",
    );
    await expect(
      prepareApiInstall({ source: LOCAL_API, config, allowPrivateEndpoint: true }),
    ).resolves.toMatchObject({ source: LOCAL_API, operationCount: 1 });
  });

  it("requires operator configuration on every call regardless of stored owner", async () => {
    const install = {
      id: "api-local",
      kind: "api",
      name: "Local API",
      source: LOCAL_API,
      secretId: null,
      createdAt: new Date(0),
      config,
    };
    const deployment = { ownerUserId: "owner-1" };
    const prisma = {
      ...unrestrictedSpace,
      capabilityInstall: { findFirst: vi.fn().mockResolvedValue(install) },
      deploymentSettings: { findUnique: vi.fn(async () => deployment) },
    };
    const fetch = vi.fn(async () => Response.json({ items: [] }));
    const execute = async (userId: string, instanceFlag = false) => {
      const provider = new InstalledConnectorProvider(
        prisma as never,
        {} as never,
        { fetch: fetch as unknown as typeof globalThis.fetch },
        instanceFlag,
      );
      const events = [];
      for await (const event of provider.execute(
        {
          tool: "list_items",
          args: {},
          executionId: "call-1",
          route: { connectorId: "installed", resourceId: install.id, toolName: "list_items" },
        },
        { spaceId: "space-1", userId, signal: new AbortController().signal } as never,
      )) {
        events.push(event);
      }
      return events;
    };

    await expect(execute("owner-1")).resolves.toMatchObject([{ type: "error" }]);
    await expect(execute("member-1")).resolves.toEqual([
      {
        type: "error",
        reason: "unknown",
        message:
          "Connector URL must use HTTPS. Set MCP_ALLOW_PRIVATE_ENDPOINT=true on the API and worker to allow it.",
      },
    ]);
    await expect(execute("member-1", true)).resolves.toMatchObject([{ type: "result" }]);
    // Installed while this user owned the deployment: no longer reachable after the change.
    deployment.ownerUserId = "member-1";
    await expect(execute("owner-1")).resolves.toMatchObject([{ type: "error" }]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("declared JSON request bodies", () => {
  it.each([
    ["DELETE", true, { body: { ids: ["item-1"] } }, '{"ids":["item-1"]}', "?dryRun=true"],
    ["DELETE", true, { body: null }, "null", "?dryRun=true"],
    ["POST", true, { body: null }, "null", "?dryRun=true"],
    ["DELETE", "query", { body: "legacy" }, undefined, "?dryRun=true&body=legacy"],
    ["DELETE", "header", { body: "legacy" }, undefined, "?dryRun=true"],
    ["DELETE", false, { body: { ids: ["item-1"] } }, undefined, "?dryRun=true"],
    ["POST", "query", { body: null }, "{}", "?dryRun=true"],
    ["DELETE", true, {}, undefined, "?dryRun=true"],
    ["POST", true, { title: "legacy" }, '{"title":"legacy"}', "?dryRun=true"],
  ] as const)(
    "preserves %s bodies (declared: %s, args: %j)",
    async (method, declared, supplied, body, query) => {
      const imported = importOpenApiDocument({
        openapi: "3.1.0",
        servers: [{ url: "https://93.184.216.34/v1" }],
        paths: {
          "/items/{itemId}": {
            [method.toLowerCase()]: {
              operationId: "changeItems",
              parameters: [
                { name: "itemId", in: "path", required: true, schema: { type: "string" } },
                { name: "dryRun", in: "query", schema: { type: "boolean" } },
                { name: "If-Match", in: "header", schema: { type: "string" } },
                ...(typeof declared === "string"
                  ? [{ name: "body", in: declared, schema: { type: ["string", "null"] } }]
                  : []),
              ],
              ...(declared === true
                ? {
                    requestBody: {
                      content: {
                        "application/json": {
                          schema: {
                            type: ["object", "null"],
                            properties: { ids: { type: "array", items: { type: "string" } } },
                          },
                        },
                      },
                    },
                  }
                : {}),
            },
          },
        },
      });
      const args = parseConnectorToolArgs(imported.operations[0]!.inputSchema, {
        itemId: "item/1",
        dryRun: true,
        "If-Match": "v2",
        ...supplied,
      });
      const install = {
        id: "json-body",
        kind: "api",
        source: imported.baseUrl,
        secretId: null,
        config: { auth: { type: "none" }, operations: imported.operations },
      };
      const fetch = vi.fn(async () => Response.json({ ok: true }));
      const provider = new InstalledConnectorProvider(
        {
          ...unrestrictedSpace,
          capabilityInstall: { findFirst: vi.fn(async () => install) },
        } as never,
        {} as never,
        { fetch },
      );
      const events = [];
      for await (const event of provider.execute(
        {
          tool: "changeItems",
          args,
          executionId: "test",
          route: { connectorId: "installed", resourceId: install.id, toolName: "changeItems" },
        },
        { spaceId: "space-1", userId: "user-1", signal: AbortSignal.timeout(5000) } as never,
      ))
        events.push(event);
      expect(events).toMatchObject([{ type: "result" }]);
      expect(fetch).toHaveBeenCalledOnce();
      const [url, init] = fetch.mock.lastCall as unknown as [URL, RequestInit];
      expect(String(url)).toBe(`https://93.184.216.34/v1/items/item%2F1${query}`);
      expect(init.method).toBe(method);
      expect(new Headers(init.headers).get("if-match")).toBe("v2");
      expect(new Headers(init.headers).get("content-type")).toBe(
        body === undefined ? null : "application/json",
      );
      expect(init.body).toBe(body);
      if (declared === "header") expect(new Headers(init.headers).get("body")).toBe("legacy");
    },
  );
});

describe("built-in API source presets (Postiz)", () => {
  const resolvePublic = async () => [{ address: "93.184.216.34", family: 4 as const }];

  it("pins the official Postiz Public API URL and raw Authorization header and verifies with /is-connected", async () => {
    const syntheticKey = "synthetic-postiz-api-key-0123456789";
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.postiz.com/public/v1/is-connected");
      expect(init?.method).toBe("GET");
      // Postiz Public API expects the raw API key in Authorization, without a Bearer prefix.
      expect(new Headers(init?.headers).get("authorization")).toBe(syntheticKey);
      return Response.json({ connected: true });
    });

    const prepared = await prepareApiInstall({
      source: "https://untrusted.example/override",
      config: { preset: "postiz-api" },
      credential: syntheticKey,
      remote: { fetch, resolveHostname: resolvePublic },
    });

    expect(fetch).toHaveBeenCalledOnce();
    expect(prepared.source).toBe("https://api.postiz.com/public/v1");
    expect(prepared.config).toMatchObject({
      preset: "postiz-api",
      auth: { type: "header", name: "Authorization" },
      headers: {},
    });
    expect(prepared.operationCount).toBeGreaterThanOrEqual(15);

    // Executing a Postiz operation sends the raw Authorization header and redacts any echoed key.
    const execFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.postiz.com/public/v1/integrations");
      expect(new Headers(init?.headers).get("authorization")).toBe(syntheticKey);
      return Response.json([{ id: "chan-1", name: "Synthetic X", echoed: syntheticKey }]);
    });
    const install = {
      id: "postiz-install",
      kind: "api",
      name: "Postiz",
      source: prepared.source,
      secretId: "sec-postiz",
      config: prepared.config,
    };
    const provider = new InstalledConnectorProvider(
      {
        ...unrestrictedSpace,
        capabilityInstall: { findFirst: vi.fn(async () => install) },
        secret: { findFirst: vi.fn(async () => ({ id: "sec-postiz", ciphertext: "enc" })) },
      } as never,
      { load: vi.fn(async () => syntheticKey) } as never,
      { fetch: execFetch, resolveHostname: resolvePublic },
    );
    const events = [];
    for await (const event of provider.execute(
      {
        tool: "listIntegrations",
        args: {},
        executionId: "exec-1",
        route: { connectorId: "installed", resourceId: install.id, toolName: "listIntegrations" },
      },
      { spaceId: "space-1", userId: "user-1", signal: AbortSignal.timeout(5000) } as never,
    )) {
      events.push(event);
    }
    expect(execFetch).toHaveBeenCalledOnce();
    expect(events).toEqual([
      {
        type: "result",
        data: {
          status: 200,
          data: [{ id: "chan-1", name: "Synthetic X", echoed: "[redacted]" }],
        },
      },
    ]);
  });

  it("rejects missing, invalid, or unknown API presets and redacts leaked credentials", async () => {
    const syntheticKey = "synthetic-postiz-secret-9876543210";
    await expect(
      prepareApiInstall({
        source: "https://api.postiz.com/public/v1",
        config: { preset: "postiz-api" },
        remote: { resolveHostname: resolvePublic },
      }),
    ).rejects.toThrow("requires a credential");

    await expect(
      prepareApiInstall({
        source: "https://api.postiz.com/public/v1",
        config: { preset: "unknown-preset" },
        credential: syntheticKey,
        remote: { resolveHostname: resolvePublic },
      }),
    ).rejects.toThrow("Unknown API preset");

    await expect(
      prepareApiInstall({
        source: "https://api.postiz.com/public/v1",
        config: { preset: "postiz-api" },
        credential: syntheticKey,
        remote: {
          fetch: async () => new Response("Unauthorized", { status: 401 }),
          resolveHostname: resolvePublic,
        },
      }),
    ).rejects.toThrow("API key was rejected");

    const networkError = await prepareApiInstall({
      source: "https://api.postiz.com/public/v1",
      config: { preset: "postiz-api" },
      credential: syntheticKey,
      remote: {
        fetch: async () => {
          throw new Error(`connect failed with ${syntheticKey}`);
        },
        resolveHostname: resolvePublic,
      },
    }).catch((err: unknown) => err as Error);
    expect(networkError).toBeInstanceOf(Error);
    expect((networkError as Error).message).not.toContain(syntheticKey);

    expect(applyMcpSourcePreset("https://custom.example/mcp", { preset: "postiz-api" })).toEqual({
      source: "https://custom.example/mcp",
      config: { preset: "custom" },
    });
  });
});
