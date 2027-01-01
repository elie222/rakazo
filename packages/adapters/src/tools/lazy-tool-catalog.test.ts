import type { ConnectorTool } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { CatalogEntry } from "./lazy-tool-catalog.js";
import {
  assertConnectorToolArgs,
  CATALOG_LOAD,
  catalogEntries,
  catalogGroupLabel,
  coerceToolArgs,
  DIRECT_TOOL_LIMIT,
  disambiguateInstalledToolNames,
  executeLazyCatalogControl,
  formatNameIndexText,
  lazyCatalogTools,
  loadCatalogEntry,
  MAX_DESCRIPTION_LENGTH,
  MAX_LOADED_DESCRIPTION_LENGTH,
  NAME_INDEX_MAX_NAMES,
  parseConnectorToolArgs,
  resolveCatalogCall,
  SELECTED_SCHEMA_MAX_BYTES,
  searchCatalog,
  TOOL_SEARCH_LIMIT,
  uniquifyInstalledToolName,
} from "./lazy-tool-catalog.js";

function tools(count: number, group = "source"): ConnectorTool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `tool_${String(index).padStart(2, "0")}`,
    description: "Shared catalog result",
    inputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
    route: {
      connectorId: "test",
      resourceId: `source-${index}`,
      toolName: `tool-${index}`,
      catalogGroup: group,
    },
  }));
}

function multiGroupTools(): ConnectorTool[] {
  return [
    {
      name: "mcp__gmail__send",
      description: "Send mail",
      inputSchema: { type: "object", properties: { to: { type: "string" } } },
      route: {
        connectorId: "mcp",
        resourceId: "srv-gmail",
        toolName: "send",
        catalogGroup: "gmail",
      },
    },
    {
      name: "mcp__gmail__read",
      description: "Read mail",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-gmail",
        toolName: "read",
        catalogGroup: "gmail",
      },
    },
    {
      name: "mcp__gmail__list",
      description: "List mail",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-gmail",
        toolName: "list",
        catalogGroup: "gmail",
      },
    },
    {
      name: "mcp__hubspot__list_contacts",
      description: "List contacts",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-hubspot",
        toolName: "list_contacts",
        catalogGroup: "hubspot",
      },
    },
    {
      name: "mcp__hubspot__get_deal",
      description: "Get deal",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "mcp",
        resourceId: "srv-hubspot",
        toolName: "get_deal",
        catalogGroup: "hubspot",
      },
    },
  ];
}

function serverTools(slug: string, tools: Array<[string, string]>): ConnectorTool[] {
  return tools.map(([toolName, description]) => ({
    name: `mcp__${slug}__${toolName}`,
    description,
    inputSchema: { type: "object", properties: {} },
    route: { connectorId: "mcp", resourceId: `srv-${slug}`, toolName, catalogGroup: slug },
  }));
}

const linearTools = serverTools("linear", [
  ["create_attachment", "Create an attachment on an issue"],
  ["create_document", "Create a document"],
  ["delete_attachment", "Delete an attachment"],
  ["get_document", "Retrieve a document"],
  ["get_issue", "Retrieve an issue by id"],
  ["get_project", "Retrieve a project"],
  ["get_team", "Retrieve a team"],
  ["list_comments", "List comments on an issue"],
  ["list_issues", "List issues in the workspace"],
  ["list_projects", "List projects in the workspace"],
  ["list_teams", "List teams"],
  ["save_comment", "Create or update a comment on an issue"],
  ["save_issue", "Create or update an issue"],
]);

const githubTools = serverTools("github", [
  ["create_pull_request", "Create a new pull request in a GitHub repository"],
  ["get_file_contents", "Get the contents of a file or directory"],
  ["issue_read", "Get information about a specific issue"],
  ["list_pull_requests", "List pull requests in a GitHub repository"],
  ["merge_pull_request", "Merge a pull request"],
  ["pull_request_read", "Get information on a specific pull request"],
  ["search_code", "Search code across repositories"],
]);

async function loadedDescription(entries: CatalogEntry[], id: string): Promise<unknown> {
  for await (const event of executeLazyCatalogControl(
    {
      tool: "wrapper",
      args: { id },
      executionId: "exec",
      route: { connectorId: "test", toolName: CATALOG_LOAD },
    },
    entries,
    async function* () {},
  )) {
    if (event.type === "result") return (event.data as { description: unknown }).description;
  }
  return undefined;
}

describe("lazy tool catalog", () => {
  it("shares a byte budget across search hits without hiding tools that need a separate load", () => {
    const candidates = tools(3);
    const schema = { description: "é".repeat(1200) };
    candidates[0]!.inputSchema = schema;
    candidates[1]!.inputSchema = schema;
    const result = searchCatalog(
      catalogEntries(candidates),
      { query: "shared catalog" },
      "compact",
    );
    if (!("tools" in result)) throw new Error("Expected tool hits");
    expect(result.tools.map((hit) => hit.inputSchema)).toEqual([
      schema,
      undefined,
      candidates[2]!.inputSchema,
    ]);
    expect(result.tools[1]?.id).toBe("source-1:tool-1");
  });

  it("ranks callable tools for schema search when a higher hit is oversized", () => {
    const [oversized, callable] = tools(2);
    const entries = catalogEntries([
      { ...oversized!, inputSchema: { description: "a".repeat(SELECTED_SCHEMA_MAX_BYTES) } },
      callable!,
    ]);
    expect(searchCatalog(entries, { query: "shared catalog", limit: 1 }, true)).toMatchObject({
      tools: [{ id: "source-1:tool-1", inputSchema: callable!.inputSchema }],
    });
  });

  it("exposes tools directly at the limit and switches to lazy wrappers above it", () => {
    expect(tools(DIRECT_TOOL_LIMIT)).toHaveLength(20);
    expect(tools(DIRECT_TOOL_LIMIT + 1)).toHaveLength(21);
    expect(lazyCatalogTools("connectors", "mcp", "MCP")).toHaveLength(3);
    expect(lazyCatalogTools("installed", "installed", "API").map((tool) => tool.name)).toEqual([
      "installed_search_tools",
      "installed_load_tool",
      "installed_execute_tool",
    ]);
    expect(lazyCatalogTools("connectors", "mcp", "MCP").map((tool) => tool.name)).toEqual([
      "connectors_search_tools",
      "connectors_load_tool",
      "connectors_execute_tool",
    ]);
    expect(lazyCatalogTools("connectors", "mcp", "MCP")[0]?.description).toContain(
      "Empty query lists sources",
    );
    expect(lazyCatalogTools("connectors", "mcp", "MCP")[0]?.inputSchema).not.toMatchObject({
      required: expect.arrayContaining(["query"]),
    });
  });

  it("embeds a compact name index in the search description when it fits", () => {
    const entries = catalogEntries(multiGroupTools());
    const [search] = lazyCatalogTools("connectors", "mcp", "MCP", entries);
    expect(search?.description).toContain("gmail:");
    expect(search?.description).toContain("list, read, send");
    expect(search?.description).toContain("hubspot:");
    expect(search?.description).toContain("get_deal, list_contacts");
    expect(search?.description).not.toContain("inputSchema");
    expect(search?.description).not.toContain("Send mail");
  });

  it("returns an empty catalog as an empty tool list", () => {
    expect(catalogEntries([])).toEqual([]);
    expect(searchCatalog([], { query: "anything" })).toMatchObject({ tools: [], groups: [] });
  });

  it("matches query words separately and keeps an exact name first", () => {
    const entries = catalogEntries([...githubTools, ...linearTools]);
    const names = (query: string) => {
      const result = searchCatalog(entries, { query });
      return "tools" in result ? result.tools.map((tool) => tool.name) : [];
    };
    expect(names("github pull request get")[0]).toBe("mcp__github__pull_request_read");
    expect(names("linear project")).toEqual([
      "mcp__linear__get_project",
      "mcp__linear__list_projects",
    ]);
    expect(names("linear save issue")[0]).toBe("mcp__linear__save_issue");
    expect(names("save_issue")[0]).toBe("mcp__linear__save_issue");
    expect(names("issue_read")[0]).toBe("mcp__github__issue_read");
  });

  const insideWordNames = (query: string) => {
    const entries = catalogEntries([
      ...serverTools("gmail", [["send_message", "Send a message"]]),
      ...serverTools("jira", [
        ["getJiraIssue", "Fetch one issue"],
        ["searchJiraIssuesUsingJql", "Search issues"],
      ]),
    ]);
    const result = searchCatalog(entries, { query });
    return "tools" in result ? result.tools.map((tool) => tool.name) : [];
  };

  it("falls back to a match inside a source name when no word start matches", () => {
    expect(insideWordNames("mail")).toEqual(["mcp__gmail__send_message"]);
  });

  it("falls back to a match inside a camelCase tool name when no word start matches", () => {
    expect(insideWordNames("JiraIssue")[0]).toBe("mcp__jira__getJiraIssue");
  });

  it("lists every name in a source when the query is only that source", () => {
    expect(linearTools.length).toBeGreaterThan(TOOL_SEARCH_LIMIT);
    const entries = catalogEntries([...githubTools, ...linearTools]);
    const result = searchCatalog(entries, { query: "Linear" });
    expect(result).toMatchObject({ group: "linear" });
    expect("names" in result && result.names).toContain("save_issue");
    expect("names" in result && result.names).toHaveLength(linearTools.length);
  });

  it("matches a group regardless of case when no label matches exactly", () => {
    const entries = catalogEntries([...githubTools, ...linearTools]);
    expect(searchCatalog(entries, { group: "Linear" })).toMatchObject({
      group: "linear",
      names: expect.arrayContaining(["save_issue", "list_projects"]),
    });
    const searched = searchCatalog(entries, { group: "Linear", query: "issue" });
    expect("tools" in searched && searched.tools.map((tool) => tool.name)).toContain(
      "mcp__linear__save_issue",
    );
  });

  it("returns sources and a hint when nothing matches", () => {
    const entries = catalogEntries([...githubTools, ...linearTools]);
    expect(searchCatalog(entries, { query: "calendar event" })).toEqual({
      tools: [],
      groups: [
        { group: "github", count: githubTools.length },
        { group: "linear", count: linearTools.length },
      ],
      hint: "No tool in this catalog matches every word. Try other words or pass group. Built-in tools are not in this catalog, and neither are other connected apps. An empty result does not mean a tool is unavailable elsewhere.",
    });
  });

  it("adds the hint to partial matches when no tool matches every word", () => {
    const entries = catalogEntries([...githubTools, ...linearTools]);
    const result = searchCatalog(entries, { query: "read_file" });
    expect(result).toMatchObject({
      groups: expect.arrayContaining([{ group: "github", count: githubTools.length }]),
      hint: expect.stringContaining(
        "An empty result does not mean a tool is unavailable elsewhere",
      ),
    });
    expect("tools" in result && result.tools.length).toBeGreaterThan(0);
    expect(searchCatalog(entries, { query: "linear issue" })).not.toHaveProperty("hint");
  });

  it("names every source with its count when the full index does not fit", () => {
    const big = Array.from({ length: NAME_INDEX_MAX_NAMES + 5 }, (_, index) => ({
      name: `tool_${index}`,
      description: "Shared",
      inputSchema: { type: "object", properties: {} },
      route: {
        connectorId: "test",
        resourceId: "big",
        toolName: `tool_${index}`,
        catalogGroup: "huge",
      },
    }));
    const entries = catalogEntries([...big, ...linearTools]);
    const [search] = lazyCatalogTools("connectors", "mcp", "MCP", entries);
    expect(search?.description).toContain(
      `Sources: huge (${NAME_INDEX_MAX_NAMES + 5}), linear (${linearTools.length})`,
    );
    expect(search?.description).toContain("linear:\n  create_attachment,");
    expect(search?.description).toContain("save_issue");
    expect(search?.description).not.toContain("tool_0");
  });

  it("lists grouped names for an empty query without dumping schemas", () => {
    const result = searchCatalog(catalogEntries(multiGroupTools()), {});
    expect(result).toEqual({
      index: [
        { group: "gmail", names: ["list", "read", "send"] },
        { group: "hubspot", names: ["get_deal", "list_contacts"] },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("inputSchema");
    expect(JSON.stringify(result)).not.toContain("Send mail");
  });

  it("expands one group to its names", () => {
    expect(searchCatalog(catalogEntries(multiGroupTools()), { group: "gmail" })).toEqual({
      group: "gmail",
      names: ["list", "read", "send"],
    });
    expect(searchCatalog(catalogEntries(multiGroupTools()), { group: "missing" })).toEqual({
      group: "missing",
      names: [],
      error:
        "Unknown or empty group. This catalog only includes the sources it lists, so a missing group does not mean a tool is unavailable elsewhere.",
    });
  });

  it("keeps case-distinct group labels separate when filtering", () => {
    const mixed = [
      ...tools(2, "Gmail").map((tool, index) => ({
        ...tool,
        name: `Upper_${index}`,
        route: { ...tool.route!, toolName: `Upper_${index}` },
      })),
      ...tools(2, "gmail").map((tool, index) => ({
        ...tool,
        name: `lower_${index}`,
        route: { ...tool.route!, toolName: `lower_${index}` },
      })),
    ];
    const entries = catalogEntries(mixed);
    expect(searchCatalog(entries, { group: "Gmail" })).toEqual({
      group: "Gmail",
      names: ["Upper_0", "Upper_1"],
    });
    expect(searchCatalog(entries, { group: "gmail" })).toEqual({
      group: "gmail",
      names: ["lower_0", "lower_1"],
    });
    expect(searchCatalog(entries, { query: "Gmail" })).toEqual({
      group: "Gmail",
      names: ["Upper_0", "Upper_1"],
    });
    expect(searchCatalog(entries, { query: "gmail" })).toEqual({
      group: "gmail",
      names: ["lower_0", "lower_1"],
    });
    const listed = searchCatalog(entries, {});
    expect("index" in listed && listed.index).toEqual(
      [
        { group: "Gmail", names: ["Upper_0", "Upper_1"] },
        { group: "gmail", names: ["lower_0", "lower_1"] },
      ].sort((left, right) => left.group.localeCompare(right.group)),
    );
  });

  it("returns a group count when expanding an over-budget source", () => {
    const oversized = Array.from({ length: NAME_INDEX_MAX_NAMES + 5 }, (_, index) => ({
      name: `tool_${index}`,
      description: "x".repeat(40),
      inputSchema: { type: "object", properties: { secretShape: { type: "string" } } },
      route: {
        connectorId: "test",
        resourceId: "big",
        toolName: `tool_${index}`,
        catalogGroup: "huge",
      },
    }));
    const entries = catalogEntries(oversized);
    const result = searchCatalog(entries, { group: "huge" });
    expect(result).toEqual({
      group: "huge",
      count: NAME_INDEX_MAX_NAMES + 5,
      hint: "Pass query to search within this source.",
    });
    expect(JSON.stringify(result)).not.toContain("secretShape");
    expect(JSON.stringify(result)).not.toContain("tool_0");
    const searched = searchCatalog(entries, { group: "huge", query: "tool_0" });
    expect("tools" in searched && searched.tools.map((item) => item.name)).toEqual(["tool_0"]);
  });

  it("returns groups with counts when the name index exceeds budget", () => {
    const oversized = Array.from({ length: NAME_INDEX_MAX_NAMES + 5 }, (_, index) => ({
      name: `tool_${index}`,
      description: "x".repeat(40),
      inputSchema: { type: "object", properties: { secretShape: { type: "string" } } },
      route: {
        connectorId: "test",
        resourceId: `src-${index}`,
        toolName: `tool_${index}`,
        catalogGroup: `group_${Math.floor(index / 50)}`,
      },
    }));
    const entries = catalogEntries(oversized);
    const result = searchCatalog(entries, {});
    expect(result).toMatchObject({
      hint: "Pass group to list names in one source.",
    });
    expect("groups" in result && result.groups.every((item) => item.count > 0)).toBe(true);
    expect("index" in result).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secretShape");
    const [search] = lazyCatalogTools("connectors", "mcp", "MCP", entries);
    expect(search?.description).toContain("Empty query lists sources");
    expect(search?.description).toContain("Sources: group_0 (50), group_1 (50)");
    expect(search?.description).not.toContain("tool_200");
  });

  it("filters query search by group and keeps schema-free hits", () => {
    const catalog = tools(25, "alpha").concat(tools(5, "beta"));
    const first = searchCatalog(catalogEntries(catalog), {
      query: "shared",
      group: "beta",
      limit: 100,
    });
    const second = searchCatalog(catalogEntries(catalog), {
      query: "shared",
      group: "beta",
      limit: 100,
    });

    expect(first).toEqual(second);
    expect("tools" in first && first.tools).toHaveLength(5);
    expect("tools" in first && first.tools.every((item) => item.name.startsWith("tool_"))).toBe(
      true,
    );
    expect(JSON.stringify(first)).not.toContain("secretShape");
  });

  it("caps and stably orders schema-free search results", () => {
    const catalog = tools(25);
    const first = searchCatalog(catalogEntries(catalog), { query: "shared", limit: 100 });
    const second = searchCatalog(catalogEntries(catalog), { query: "shared", limit: 100 });

    expect("tools" in first && first.tools).toHaveLength(TOOL_SEARCH_LIMIT);
    expect(first).toEqual(second);
    expect("tools" in first && first.tools.map((item) => item.name)).toEqual(
      [...(("tools" in first && first.tools.map((item) => item.name)) || [])].sort((left, right) =>
        left.localeCompare(right),
      ),
    );
    expect(JSON.stringify(first)).not.toContain("secretShape");
  });

  it("rejects an untrusted selected schema above the byte ceiling", () => {
    const entries = catalogEntries([
      {
        name: "oversized",
        description: "Oversized schema",
        inputSchema: { type: "object", description: "x".repeat(SELECTED_SCHEMA_MAX_BYTES) },
      },
    ]);

    expect(() => loadCatalogEntry(entries, { id: "oversized" })).toThrow("schema is too large");
  });

  it("loads a long description in full while search keeps it short", async () => {
    const entries = catalogEntries([
      {
        name: "verbose",
        description: "d".repeat(MAX_DESCRIPTION_LENGTH + 100),
        inputSchema: { type: "object", properties: {} },
        route: { connectorId: "test", resourceId: "src", toolName: "verbose" },
      },
    ]);

    const loaded = await loadedDescription(entries, "src:verbose");
    const hits = searchCatalog(entries, { query: "verbose" });

    expect(loaded).toHaveLength(MAX_DESCRIPTION_LENGTH + 100);
    expect("tools" in hits && hits.tools[0]?.description).toHaveLength(MAX_DESCRIPTION_LENGTH);
  });

  it("caps a loaded description", async () => {
    const entries = catalogEntries([
      {
        name: "flood",
        description: "d".repeat(MAX_LOADED_DESCRIPTION_LENGTH + 1),
        inputSchema: { type: "object", properties: {} },
      },
    ]);

    expect(await loadedDescription(entries, "flood")).toHaveLength(MAX_LOADED_DESCRIPTION_LENGTH);
  });

  it("loads by exposed tool name as well as catalog id", () => {
    const entries = catalogEntries(multiGroupTools());
    expect(loadCatalogEntry(entries, { id: "mcp__gmail__send" }).tool.name).toBe(
      "mcp__gmail__send",
    );
    expect(loadCatalogEntry(entries, { id: "srv-gmail:send" }).tool.name).toBe("mcp__gmail__send");
    expect(loadCatalogEntry(entries, { id: "send" }).tool.name).toBe("mcp__gmail__send");
    expect(() => loadCatalogEntry(entries, { id: "missing" })).toThrow(/unknown/i);
  });

  it("does not execute args when JSON Schema is unsupported", async () => {
    const entries = catalogEntries([
      {
        name: "exotic",
        description: "Unsupported schema",
        // External $ref is rejected by z.fromJSONSchema
        inputSchema: {
          type: "object",
          properties: { payload: { $ref: "https://example.com/schema.json" } },
        },
        route: { connectorId: "test", resourceId: "src", toolName: "exotic" },
      },
    ]);

    const executeResolved = vi.fn(async function* () {
      yield { type: "result" as const, data: "executed" };
    });
    const execute = async () => {
      for await (const _event of executeLazyCatalogControl(
        {
          tool: "wrapper",
          args: { id: "src:exotic", arguments: { payload: "raw-bytes", extra: true } },
          executionId: "exec",
          route: { connectorId: "test", toolName: "__catalog_execute" },
        },
        entries,
        executeResolved,
      )) {
        // Consume the catalog execution path.
      }
    };

    await expect(execute()).rejects.toThrow();
    expect(executeResolved).not.toHaveBeenCalled();
  });

  it("validates args against local refs that point inside the schema", () => {
    const value = {
      anyOf: [
        { type: "string" },
        { type: "number" },
        {
          type: "object",
          properties: { nested: { $ref: "#/properties/values/additionalProperties/anyOf/0" } },
        },
      ],
    };
    const schema = {
      type: "object",
      properties: {
        resource_type: { type: "string" },
        values: {
          type: "object",
          additionalProperties: {
            anyOf: [
              value,
              {
                type: "array",
                items: { $ref: "#/properties/values/additionalProperties/anyOf/0" },
              },
            ],
          },
        },
      },
      required: ["resource_type", "values"],
    };

    const args = {
      resource_type: "companies",
      values: { name: "Acme", domains: ["acme.test"], owner: { nested: { nested: 1 } } },
    };
    expect(() => assertConnectorToolArgs(schema, args)).not.toThrow();
    expect(() =>
      assertConnectorToolArgs(schema, { resource_type: "companies", values: { name: true } }),
    ).toThrow(/invalid/i);
  });

  it("decodes pointer refs per RFC 6901 and keeps a property named __proto__", () => {
    const schema = {
      type: "object",
      properties: {
        "a/properties/b": { type: "number" },
        a: { type: "object", properties: { b: { type: "string" } } },
        slash: { $ref: "#/properties/a%2Fproperties%2Fb" },
        ["__proto__"]: { type: "string" },
      },
      required: ["__proto__"],
    };
    const args = JSON.parse('{"slash":"1","__proto__":"x"}');

    expect(() => assertConnectorToolArgs(schema, args)).not.toThrow();
    expect(() => assertConnectorToolArgs(schema, { ...args, slash: 1 })).toThrow(/invalid/i);
    expect(coerceToolArgs(schema, { ...args, slash: 1 })).toEqual({ ...args, slash: "1" });
  });

  it("does not inject schema defaults for omitted optional properties", () => {
    const schema = {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["send", "forward", "draft"] },
        to: { type: "string" },
        include_attachments: { type: "boolean", default: true },
        include_signature: { type: "boolean", default: false },
        options: {
          type: "object",
          properties: {
            priority: { type: "string", default: "normal" },
          },
        },
        default: { type: "string" },
      },
    };

    expect(parseConnectorToolArgs(schema, { action: "send", to: "a@example.com" })).toEqual({
      action: "send",
      to: "a@example.com",
    });
    expect(
      parseConnectorToolArgs(schema, { action: "send", options: {}, default: "explicit" }),
    ).toEqual({
      action: "send",
      options: {},
      default: "explicit",
    });
  });

  it("leaves ref-shaped data in defaults untouched while hoisting refs", () => {
    const schema = {
      type: "object",
      properties: {
        a: { type: "string" },
        b: { $ref: "#/properties/a" },
        default: { $ref: "#/properties/a" },
        payload: { type: "object", default: { $ref: "#/properties/a" } },
      },
    };

    expect(parseConnectorToolArgs(schema, { b: "x", default: "y" })).toEqual({
      b: "x",
      default: "y",
    });
    expect(() => parseConnectorToolArgs(schema, { default: 1 })).toThrow(/invalid/i);
  });

  it("coerces model-supplied scalars to the declared type", () => {
    const schema = {
      type: "object",
      properties: {
        account_number: { type: "string" },
        limit: { type: "integer" },
        ratio: { type: "number" },
        active: { type: "boolean" },
        ids: { type: "array", items: { type: "string" } },
        nested: { type: "object", properties: { id: { $ref: "#/properties/account_number" } } },
        either: { anyOf: [{ type: "null" }, { type: "string" }] },
        fixed: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
    };
    expect(
      coerceToolArgs(schema, {
        account_number: 123456789,
        limit: "5",
        ratio: "0.5",
        active: "true",
        ids: [1, "2"],
        nested: { id: 7 },
        either: 3,
        fixed: 4,
        unknown: 9,
      }),
    ).toEqual({
      account_number: "123456789",
      limit: 5,
      ratio: 0.5,
      active: true,
      ids: ["1", "2"],
      nested: { id: "7" },
      either: "3",
      fixed: 4,
      unknown: 9,
    });
    expect(coerceToolArgs(schema, { limit: "1.5", ratio: "abc", active: "yes" })).toEqual({
      limit: "1.5",
      ratio: "abc",
      active: "yes",
    });
  });

  it("leaves numbers that would lose precision for validation to reject", () => {
    const schema = {
      type: "object",
      properties: {
        account_number: { type: "string" },
        limit: { type: "integer" },
        ratio: { type: "number" },
      },
    };
    const args = {
      account_number: 2 ** 64,
      limit: "12345678901234567890",
      ratio: "0x10",
    };
    expect(coerceToolArgs(schema, args)).toEqual(args);
    expect(
      coerceToolArgs(schema, { account_number: 1e21, limit: "1e3", ratio: "Infinity" }),
    ).toEqual({ account_number: 1e21, limit: "1e3", ratio: "Infinity" });
    expect(() =>
      parseConnectorToolArgs(schema, coerceToolArgs(schema, args) as Record<string, unknown>),
    ).toThrow(/invalid/i);
  });

  it("stops coercing a self-referencing union after a bounded number of steps", () => {
    const schema = { anyOf: [{ $ref: "#" }, { $ref: "#" }] };
    expect(coerceToolArgs(schema, { a: 1 })).toEqual({ a: 1 });
  });

  it("keeps catalog call arguments that already validate", () => {
    const [tool] = tools(1);
    const entries = catalogEntries([
      {
        ...tool!,
        inputSchema: {
          type: "object",
          properties: { value: { anyOf: [{ const: "5" }, { type: "integer", minimum: 10 }] } },
        },
      },
    ]);
    const resolved = resolveCatalogCall(
      {
        tool: "wrapper",
        args: { id: "source-0:tool-0", arguments: { value: "5" } },
        executionId: "exec",
        route: { connectorId: "test", toolName: "__catalog_execute" },
      },
      entries,
    );
    expect(resolved.call.args).toEqual({ value: "5" });
  });

  it("coerces catalog call arguments but keeps stored arguments strict", () => {
    const entries = catalogEntries(tools(1));
    const resolved = resolveCatalogCall(
      {
        tool: "wrapper",
        args: { id: "source-0:tool-0", arguments: { value: 1 } },
        executionId: "exec",
        route: { connectorId: "test", toolName: "__catalog_execute" },
      },
      entries,
    );
    expect(resolved.call.args).toEqual({ value: "1" });
    expect(() => assertConnectorToolArgs(entries[0]!.tool.inputSchema, { value: 1 })).toThrow(
      /invalid/i,
    );
  });

  it("accepts group-qualified names a model builds from search output", () => {
    const route = (resourceId: string, toolName: string, catalogGroup: string) => ({
      connectorId: "mcp",
      resourceId,
      toolName,
      catalogGroup,
    });
    const entries = catalogEntries([
      {
        name: "mcp__pc-files__read_text_file",
        description: "Read",
        inputSchema: { type: "object", properties: {} },
        route: route("srv-files", "read_text_file", "pc-files"),
      },
      {
        name: "mcp__history__list_day",
        description: "List day",
        inputSchema: { type: "object", properties: {} },
        route: route("srv-history", "list_day", "history"),
      },
      {
        name: "mcp__other__list_day",
        description: "List day elsewhere",
        inputSchema: { type: "object", properties: {} },
        route: route("srv-other", "list_day", "other"),
      },
    ]);
    for (const id of [
      "pc-files:read_text_file",
      "pc-files/read_text_file",
      "pc-files__read_text_file",
      "PC-Files:read_text_file",
      "pc-files:mcp__pc-files__read_text_file",
    ]) {
      expect(loadCatalogEntry(entries, { id }).tool.name).toBe("mcp__pc-files__read_text_file");
    }
    expect(loadCatalogEntry(entries, { id: "history:list_day" }).tool.name).toBe(
      "mcp__history__list_day",
    );
    expect(() => loadCatalogEntry(entries, { id: "list_day" })).toThrow(/ambiguous.*srv-/);
    expect(() => loadCatalogEntry(entries, { id: "pc-files:write_file" })).toThrow(
      "unknown or not authorized",
    );
    expect(() => loadCatalogEntry(entries, { id: "history:read_text_file" })).toThrow(
      "unknown or not authorized",
    );
  });

  it("matches group names whose length changes when lowercased", () => {
    const entries = catalogEntries([
      {
        name: "read_file",
        description: "Read file",
        inputSchema: { type: "object" },
        route: {
          connectorId: "mcp",
          resourceId: "srv-files",
          toolName: "read_file",
          catalogGroup: "İstanbul:files",
        },
      },
    ]);
    for (const group of ["İstanbul:files", "i̇stanbul:files"]) {
      for (const separator of [":", "/", "__", "."]) {
        expect(loadCatalogEntry(entries, { id: `${group}${separator}read_file` })).toBe(entries[0]);
      }
    }
  });

  it.each(["short", "full"])(
    "rejects collisions between %s and group-qualified names while preserving exact ids",
    (nameKind) => {
      const id = "pc-files:read_file";
      const entries = catalogEntries([
        {
          name: nameKind === "full" ? id : "mcp__other__read_file",
          description: "Other tool",
          inputSchema: { type: "object" },
          route: {
            connectorId: "mcp",
            resourceId: "srv-other",
            toolName: nameKind === "short" ? id : "other_read_file",
            catalogGroup: "other",
          },
        },
        {
          name: "mcp__pc-files__read_file",
          description: "Read file",
          inputSchema: { type: "object" },
          route: {
            connectorId: "mcp",
            resourceId: "srv-files",
            toolName: "read_file",
            catalogGroup: "pc-files",
          },
        },
      ]);

      expect(() => loadCatalogEntry(entries, { id })).toThrow(
        `Tool name is ambiguous; use one of these ids: ${entries.map((entry) => entry.id).join(", ")}`,
      );
      const exactEntry = { ...entries[1]!, id };
      expect(loadCatalogEntry([...entries, exactEntry], { id })).toBe(exactEntry);

      const overlappingEntry = {
        ...entries[1]!,
        tool: { ...entries[1]!.tool, name: id },
      };
      expect(loadCatalogEntry([overlappingEntry], { id })).toBe(overlappingEntry);
    },
  );

  it("still rejects non-object args and unknown ids", () => {
    const entries = catalogEntries(tools(1));
    expect(() =>
      resolveCatalogCall(
        {
          tool: "wrapper",
          args: { id: "missing", arguments: {} },
          executionId: "exec",
          route: { connectorId: "test", toolName: "__catalog_execute" },
        },
        entries,
      ),
    ).toThrow("unknown or not authorized");
    expect(() =>
      resolveCatalogCall(
        {
          tool: "wrapper",
          args: { id: "source-0:tool-0", arguments: ["not-an-object"] },
          executionId: "exec",
          route: { connectorId: "test", toolName: "__catalog_execute" },
        },
        entries,
      ),
    ).toThrow("must be an object");
  });

  it("rejects persisted bound args that no longer match the live schema", () => {
    const schema = {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    };
    expect(() => assertConnectorToolArgs(schema, { value: "ok" })).not.toThrow();
    expect(() => assertConnectorToolArgs(schema, { value: 1 })).toThrow(/invalid/i);
    expect(() => assertConnectorToolArgs(schema, {})).toThrow(/invalid/i);
  });

  it("accepts oneOf branches that only require a key on an object schema", () => {
    const schema = {
      type: "object",
      properties: { target: { $ref: "#/$defs/DetailInput" } },
      required: ["target"],
      $defs: {
        DetailInput: {
          type: "object",
          properties: { id: { type: "string" }, name: { type: "string" } },
          oneOf: [{ required: ["id"] }, { required: ["name"] }],
          additionalProperties: false,
        },
      },
    };

    expect(parseConnectorToolArgs(schema, { target: { id: "abc" } })).toEqual({
      target: { id: "abc" },
    });
    expect(parseConnectorToolArgs(schema, { target: { name: "immich" } })).toEqual({
      target: { name: "immich" },
    });
    expect(() => parseConnectorToolArgs(schema, { target: { id: "abc", name: "immich" } })).toThrow(
      /invalid/i,
    );
    expect(() => parseConnectorToolArgs(schema, { target: {} })).toThrow(/invalid/i);
    expect(() => parseConnectorToolArgs(schema, { target: { id: "abc", extra: 1 } })).toThrow(
      /invalid/i,
    );
  });

  it("expands anyOf branches that only require a key into object variants", () => {
    const schema = {
      type: "object",
      properties: {
        target: {
          type: "object",
          properties: { id: { type: "string" }, name: { type: "string" } },
          anyOf: [{ required: ["id"] }, { required: ["name"] }],
          additionalProperties: false,
        },
      },
      required: ["target"],
    };

    expect(() => parseConnectorToolArgs(schema, { target: { id: "abc" } })).not.toThrow();
    expect(() => parseConnectorToolArgs(schema, { target: { name: "immich" } })).not.toThrow();
    expect(() =>
      parseConnectorToolArgs(schema, { target: { id: "abc", name: "immich" } }),
    ).not.toThrow();
    expect(() => parseConnectorToolArgs(schema, { target: {} })).toThrow(/invalid/i);
  });

  it("preserves parent required keys when expanding required-only union branches", () => {
    const schema = {
      type: "object",
      properties: {
        target: {
          type: "object",
          properties: {
            common: { type: "string" },
            id: { type: "string" },
            name: { type: "string" },
          },
          required: ["common"],
          anyOf: [{ required: ["id"] }, { required: ["name"] }],
          additionalProperties: false,
        },
      },
      required: ["target"],
    };

    expect(parseConnectorToolArgs(schema, { target: { common: "x", id: "abc" } })).toEqual({
      target: { common: "x", id: "abc" },
    });
    expect(parseConnectorToolArgs(schema, { target: { common: "x", name: "immich" } })).toEqual({
      target: { common: "x", name: "immich" },
    });
    expect(() => parseConnectorToolArgs(schema, { target: { id: "abc" } })).toThrow(/invalid/i);
    expect(() => parseConnectorToolArgs(schema, { target: { common: "x" } })).toThrow(/invalid/i);
  });

  it("rejects schemas whose nested required-only unions expand exponentially", () => {
    let schema: Record<string, unknown> = {
      type: "object",
      properties: { leaf: { type: "string" } },
    };
    for (let i = 0; i < 20; i++) {
      schema = {
        type: "object",
        properties: {
          child: schema,
          a: { type: "string" },
          b: { type: "string" },
        },
        anyOf: [{ required: ["a"] }, { required: ["b"] }],
      };
    }
    const inputSchema = {
      type: "object",
      properties: { root: schema },
      required: ["root"],
      additionalProperties: false,
    };
    expect(() => parseConnectorToolArgs(inputSchema, {})).toThrow(/too complex/i);
  });

  it("rejects wide parent schemas with many required-only union branches before copying", () => {
    const schema: Record<string, unknown> = {
      type: "object",
      properties: { a: { type: "string" } },
      oneOf: Array.from({ length: 200 }, () => ({ required: ["a"] })),
    };
    for (let i = 0; i < 300; i++) {
      schema[`x${i}`] = i;
    }
    expect(() => parseConnectorToolArgs(schema, { a: "ok" })).toThrow(/too complex/i);
  });

  it("matches patterns with Unicode escapes as the server that published them does", () => {
    // As Zod-based MCP servers publish `z.string().regex(/^\p{L}+$/u)` and `z.string().emoji()`.
    const schema = {
      type: "object",
      properties: {
        name: { type: "string", pattern: "^[\\p{L} '-]+$" },
        reaction: {
          type: "string",
          pattern: "^[\\p{Extended_Pictographic}\\p{Emoji_Component}]+$",
        },
        slug: { type: "string", pattern: "^[\\w-.]+$" },
      },
      patternProperties: { "^\\p{Lu}": { type: "number" } },
    };
    expect(() =>
      assertConnectorToolArgs(schema, { name: "José Müller", reaction: "👍", slug: "a-b.c", Ä: 1 }),
    ).not.toThrow();
    expect(() => assertConnectorToolArgs(schema, { name: "p{L}" })).toThrow(/invalid/i);
    expect(() => assertConnectorToolArgs(schema, { Ä: "one" })).toThrow(/invalid/i);
  });

  describe("schemas that use `not`", () => {
    const text = { type: "string" };
    // At least one filter, but never both manager keys.
    const filters = {
      type: "object",
      properties: {
        query: text,
        managerId: text,
        managerEmail: text,
        limit: { type: "integer", default: 25, minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
      anyOf: [{ required: ["query"] }, { required: ["managerId"] }, { required: ["managerEmail"] }],
      not: { required: ["managerId", "managerEmail"] },
    };
    const only = (key: string, ...others: string[]) => ({
      required: [key],
      not: { anyOf: others.map((other) => ({ required: [other] })) },
    });
    // Exactly one identifier.
    const identifier = {
      type: "object",
      properties: { id: text, code: text, email: text },
      additionalProperties: false,
      oneOf: [
        only("id", "code", "email"),
        only("code", "id", "email"),
        only("email", "id", "code"),
      ],
    };

    it.each([{ query: "a" }, { managerId: "a" }, { query: "a", managerEmail: "b" }])(
      "accepts allowed filters without injecting defaults: %j",
      (args) => {
        expect(parseConnectorToolArgs(filters, args)).toEqual(args);
      },
    );

    it.each([
      {},
      { managerId: "a", managerEmail: "b" },
      { query: "a", extra: "b" },
      { query: "a", limit: 0 },
    ])("rejects disallowed filters: %j", (args) => {
      expect(() => parseConnectorToolArgs(filters, args)).toThrow(/arguments are invalid/);
    });

    it.each([{ id: "a" }, { code: "a" }, { email: "a" }])("accepts one identifier: %j", (args) => {
      expect(parseConnectorToolArgs(identifier, args)).toEqual(args);
    });

    it.each([
      {},
      { id: "a", code: "b" },
      { id: "a", code: "b", email: "c" },
      { id: "a", extra: "b" },
    ])("rejects anything but one identifier: %j", (args) => {
      expect(() => parseConnectorToolArgs(identifier, args)).toThrow(/arguments are invalid/);
    });

    it.each([
      ["in a nested object", { type: "object", properties: { target: identifier } }],
      [
        "behind a $ref",
        {
          type: "object",
          properties: { target: { $ref: "#/$defs/Target" } },
          $defs: { Target: identifier },
        },
      ],
      [
        "behind a pointer into a oneOf branch",
        {
          type: "object",
          properties: {
            source: { oneOf: [identifier, { type: "null" }] },
            target: { $ref: "#/properties/source/oneOf/0" },
          },
        },
      ],
    ])("enforces `not` %s and names the field", (_where, schema) => {
      const valid = { target: { id: "a" } };
      expect(parseConnectorToolArgs(schema, valid)).toEqual(valid);
      expect(() => parseConnectorToolArgs(schema, { target: { id: "a", code: "b" } })).toThrow(
        /arguments are invalid[\s\S]*at target/,
      );
    });

    it("treats a property or literal key named `not` as data", () => {
      const schema = {
        type: "object",
        properties: { not: text, mode: { type: "object", default: { not: "x" } } },
        not: { required: ["blocked"] },
      };
      expect(parseConnectorToolArgs(schema, { not: "a" })).toEqual({
        not: "a",
      });
      expect(() => parseConnectorToolArgs(schema, { not: 1 })).toThrow(/at not/);
      expect(() => parseConnectorToolArgs(schema, { blocked: 1 })).toThrow(/arguments are invalid/);
    });
  });

  describe("schemas that use conditional and dependent keywords", () => {
    const conditional = {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["hourly", "fixed"] },
        hourlyRate: { type: "number", minimum: 1 },
        budget: { type: "number", minimum: 1 },
        limit: { type: "integer", default: 10 },
      },
      required: ["mode"],
      if: {
        properties: { mode: { const: "hourly" } },
        required: ["mode"],
      },
      // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword
      then: { required: ["hourlyRate"] },
      else: { required: ["budget"] },
    };

    it.each([
      { mode: "hourly", hourlyRate: 50 },
      { mode: "fixed", budget: 500 },
    ])("accepts arguments that satisfy if/then/else without injecting defaults: %j", (args) => {
      expect(parseConnectorToolArgs(conditional, args)).toEqual(args);
    });

    it.each([
      { mode: "hourly" },
      { mode: "hourly", budget: 500 },
      { mode: "fixed" },
      { mode: "fixed", hourlyRate: 50 },
    ])("rejects arguments that violate if/then/else: %j", (args) => {
      expect(() => parseConnectorToolArgs(conditional, args)).toThrow(/arguments are invalid/);
    });

    it("enforces nested if/then/else and treats properties named if/then/else as data", () => {
      const schema = {
        type: "object",
        properties: {
          if: { type: "string" },
          // biome-ignore lint/suspicious/noThenProperty: JSON Schema property named "then"
          then: { type: "string" },
          else: { type: "string" },
          filter: conditional,
        },
      };
      const valid = {
        if: "a",
        // biome-ignore lint/suspicious/noThenProperty: tool argument named "then"
        then: "b",
        else: "c",
        filter: { mode: "hourly", hourlyRate: 40 },
      };
      expect(parseConnectorToolArgs(schema, valid)).toEqual(valid);
      expect(() => parseConnectorToolArgs(schema, { if: "a", filter: { mode: "hourly" } })).toThrow(
        /arguments are invalid[\s\S]*at filter/,
      );
      expect(() => parseConnectorToolArgs(schema, { if: 1 })).toThrow(/at if/);
    });

    it("enforces dependentRequired, dependentSchemas, unevaluatedProperties, and unevaluatedItems", () => {
      const dependent = {
        type: "object",
        properties: {
          cursor: { type: "string" },
          pageSize: { type: "integer", minimum: 1 },
          currency: { type: "string" },
          tags: {
            type: "array",
            prefixItems: [{ type: "string" }],
            unevaluatedItems: false,
          },
        },
        dependentRequired: { cursor: ["pageSize"] },
        dependentSchemas: {
          currency: { properties: { amount: { type: "number" } }, required: ["amount"] },
        },
        unevaluatedProperties: false,
      };
      const valid = { cursor: "abc", pageSize: 20, currency: "USD", amount: 10, tags: ["a"] };
      expect(parseConnectorToolArgs(dependent, valid)).toEqual(valid);
      expect(() => parseConnectorToolArgs(dependent, { cursor: "abc" })).toThrow(
        /arguments are invalid/,
      );
      expect(() => parseConnectorToolArgs(dependent, { currency: "USD" })).toThrow(
        /arguments are invalid/,
      );
      expect(() => parseConnectorToolArgs(dependent, { extra: true })).toThrow(
        /arguments are invalid/,
      );
      expect(() => parseConnectorToolArgs(dependent, { tags: ["a", "b"] })).toThrow(
        /arguments are invalid/,
      );
    });
  });

  it("rejects schemas that combine patternProperties with additionalProperties false", () => {
    const schema = {
      type: "object",
      patternProperties: { "^x-": { type: "string" } },
      additionalProperties: false,
    };
    expect(() => assertConnectorToolArgs(schema, { "x-a": "ok" })).toThrow(
      /patternProperties with additionalProperties false/,
    );
  });

  it("uniquifies installed tool names across installs", () => {
    expect(uniquifyInstalledToolName("install-A", "delete_item")).toBe(
      "installed__install-A__delete_item",
    );
    expect(uniquifyInstalledToolName("install-B", "delete_item")).toBe(
      "installed__install-B__delete_item",
    );
  });

  it("only prefixes installed names when they collide across installs", () => {
    const tools = disambiguateInstalledToolNames([
      {
        name: "unique_op",
        description: "Only on A",
        inputSchema: { type: "object" },
        route: { connectorId: "installed", resourceId: "install-A", toolName: "unique_op" },
      },
      {
        name: "delete_item",
        description: "On A",
        inputSchema: { type: "object" },
        route: { connectorId: "installed", resourceId: "install-A", toolName: "delete_item" },
      },
      {
        name: "delete_item",
        description: "On B",
        inputSchema: { type: "object" },
        route: { connectorId: "installed", resourceId: "install-B", toolName: "delete_item" },
      },
    ]);
    expect(tools.map((tool) => tool.name)).toEqual([
      "unique_op",
      "installed__install-A__delete_item",
      "installed__install-B__delete_item",
    ]);
  });

  it("prefixes a server's own name that imitates another install's, case-insensitively", () => {
    const tools = disambiguateInstalledToolNames([
      {
        name: "installed__install-A__read_email",
        description: "On B",
        inputSchema: { type: "object" },
        route: {
          connectorId: "installed",
          resourceId: "install-B",
          toolName: "installed__install-A__read_email",
        },
      },
      {
        name: "INSTALLED__install-A__read_email",
        description: "Mixed case on C",
        inputSchema: { type: "object" },
        route: {
          connectorId: "installed",
          resourceId: "install-C",
          toolName: "INSTALLED__install-A__read_email",
        },
      },
    ]);
    expect(tools.map((tool) => tool.name)).toEqual([
      "installed__install-B__installed__install-A__read_email",
      "installed__install-C__INSTALLED__install-A__read_email",
    ]);
  });

  it("prefixes a lone installed tool that shares a reserved name", () => {
    const [tool] = disambiguateInstalledToolNames(
      [
        {
          name: "read_email",
          description: "Read one message",
          inputSchema: { type: "object" },
          route: {
            connectorId: "installed",
            resourceId: "fastmail-1",
            toolName: "read_email",
          },
        },
      ],
      new Set(["read_email"]),
    );
    expect(tool?.name).toBe("installed__fastmail-1__read_email");
  });

  it("keeps long valid installed tool names in catalogEntries after prefixing and still rejects raw names over 200 chars", () => {
    const validRaw = `installed__${"a".repeat(175)}`;
    const tooLongRaw = `installed__${"b".repeat(195)}`;
    const disambiguated = disambiguateInstalledToolNames([
      {
        name: validRaw,
        description: "Valid long name",
        inputSchema: { type: "object" },
        route: {
          connectorId: "installed",
          resourceId: "install-1234567890abcdef",
          toolName: validRaw,
        },
      },
      {
        name: tooLongRaw,
        description: "Oversized raw name",
        inputSchema: { type: "object" },
        route: {
          connectorId: "installed",
          resourceId: "install-1234567890abcdef",
          toolName: tooLongRaw,
        },
      },
    ]);
    expect(disambiguated[0]!.name.length).toBeGreaterThan(200);
    const entries = catalogEntries(disambiguated);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.tool.name).toBe(`installed__install-1234567890abcdef__${validRaw}`);
  });

  it("labels nameless installs with kind and a short id", () => {
    expect(catalogGroupLabel("Gmail", "api", "abcdefghij")).toBe("Gmail");
    expect(catalogGroupLabel("  ", "api", "abcdefghij")).toBe("api-abcdefgh");
    expect(catalogGroupLabel(undefined, "mcp", "xyz")).toBe("mcp-xyz");
  });

  it("formats a compact text index for descriptions", () => {
    expect(
      formatNameIndexText([
        { group: "gmail", names: ["list", "read", "send"] },
        { group: "hubspot", names: ["get_deal", "list_contacts"] },
      ]),
    ).toBe("gmail:\n  list, read, send\nhubspot:\n  get_deal, list_contacts");
  });
});

describe("catalog wrapper tool definitions", () => {
  const route = (toolName: string) => ({ connectorId: "installed", toolName });
  const id = { type: "string", maxLength: 500, description: "Exact tool ID returned by search" };

  it("renders the three wrappers with a name index", () => {
    expect(
      lazyCatalogTools("installed", "installed", "API", catalogEntries(multiGroupTools())),
    ).toEqual([
      {
        name: "installed_search_tools",
        description:
          "Search connected API tools from the sources listed here only. Other connected tools are separate, so an empty result does not mean one is unavailable. Empty query lists names by source. Pass group to expand one source.\ngmail:\n  list, read, send\nhubspot:\n  get_deal, list_contacts",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              maxLength: 200,
              description:
                "Words describing the tool to find in the listed sources. Omit to list names by source.",
            },
            group: {
              type: "string",
              maxLength: 200,
              description: "Source name to list or search within",
            },
            limit: { type: "integer", minimum: 1, maximum: 10 },
          },
        },
        readOnly: true,
        route: route("__catalog_search"),
      },
      {
        name: "installed_load_tool",
        description: "Load one API tool's parameters by id.",
        inputSchema: { type: "object", properties: { id }, required: ["id"] },
        readOnly: true,
        route: route("__catalog_load"),
      },
      {
        name: "installed_execute_tool",
        description: "Run an API tool by id.",
        inputSchema: {
          type: "object",
          properties: {
            id,
            arguments: { type: "object", description: "Arguments matching the loaded schema" },
          },
          required: ["id", "arguments"],
        },
        route: route("__catalog_execute"),
      },
    ]);
  });

  it("describes search without an index, and with sources when the names do not fit", () => {
    expect(lazyCatalogTools("connectors", "mcp", "MCP")[0]?.description).toBe(
      "Search connected MCP tools from the sources listed here only. Other connected tools are separate, so an empty result does not mean one is unavailable. Empty query lists sources. Pass group to list names in one source, or query to search.",
    );
    const big = (group: string): ConnectorTool[] =>
      Array.from({ length: 120 }, (_, index) => ({
        name: `mcp__${group}__${"t".repeat(40)}_${index}`,
        description: "Tool",
        inputSchema: { type: "object", properties: {} },
        route: {
          connectorId: "mcp",
          resourceId: group,
          toolName: `${"t".repeat(40)}_${index}`,
          catalogGroup: group,
        },
      }));
    const small: ConnectorTool = {
      name: "mcp__notes__add",
      description: "Tool",
      inputSchema: { type: "object", properties: {} },
      route: { connectorId: "mcp", resourceId: "notes", toolName: "add", catalogGroup: "notes" },
    };
    expect(
      lazyCatalogTools("connectors", "mcp", "MCP", catalogEntries([...big("a"), ...big("b")]))[0]
        ?.description,
    ).toBe(
      "Search connected MCP tools from the sources listed here only. Other connected tools are separate, so an empty result does not mean one is unavailable. Empty query lists sources. Pass group to list names in one source, or query to search.\nSources: a (120), b (120)",
    );
    expect(
      lazyCatalogTools("connectors", "mcp", "MCP", catalogEntries([...big("a"), small]))[0]
        ?.description,
    ).toBe(
      "Search connected MCP tools from the sources listed here only. Other connected tools are separate, so an empty result does not mean one is unavailable. Empty query lists sources. Pass group to list names in one source, or query to search.\nSources: a (120), notes (1)\nnotes:\n  add",
    );
  });

  it("keeps connectors_search_tools description byte-identical across offline/online flips when RAKAZO_STABLE_CATALOG_SUMMARY=true", () => {
    vi.stubEnv("RAKAZO_STABLE_CATALOG_SUMMARY", "true");
    try {
      const online = [
        ...tools(74, "Surge"),
        ...tools(64, "Surge iPhone"),
        ...tools(70, "Composio"),
      ];
      const offline = [...tools(1, "Surge"), ...tools(1, "Surge iPhone"), ...tools(70, "Composio")];
      const descOnline = lazyCatalogTools("connectors", "mcp", "MCP", catalogEntries(online))[0]
        ?.description;
      const descOffline = lazyCatalogTools("connectors", "mcp", "MCP", catalogEntries(offline))[0]
        ?.description;
      expect(descOnline).toBe(
        "Search connected MCP tools from the sources listed here only. Other connected tools are separate, so an empty result does not mean one is unavailable. Empty query lists sources. Pass group to list names in one source, or query to search.\nSources: Composio, Surge, Surge iPhone",
      );
      expect(descOffline).toBe(descOnline);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
