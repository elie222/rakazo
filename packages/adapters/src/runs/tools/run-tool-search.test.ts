import type { ToolSearchHit } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import { searchRunTools } from "./run-tool-search.js";

function makeCtx(
  searchPublicMcpCatalog: NonNullable<RunContext["deps"]["searchPublicMcpCatalog"]>,
  allowPersonalMcp = true,
) {
  return {
    runId: "run-1",
    context: {
      operationId: "op-1",
      traceId: "trace-1",
      spaceId: "space-1",
      userId: "user-1",
      botId: "bot-1",
      signal: new AbortController().signal,
    },
    deps: {
      prisma: {
        bot: { findFirst: vi.fn(async () => null) },
        space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalMcp } }) },
        spacePolicy: { findUnique: vi.fn(async () => null) },
      },
      searchPublicMcpCatalog,
    },
    providers: {},
    tools: {
      offered: [{ name: "connect_app" }, { name: "add_mcp_server" }, { name: "sandbox" }],
    },
    state: {
      readOutsideContent: false,
      outsideContentSources: [],
    },
    trust: {
      markReadOutsideContent: vi.fn(async () => undefined),
    },
  } as unknown as RunContext;
}

describe("searchRunTools", () => {
  it("keeps matched deferred built-in tools instead of falling back to the public MCP directory", async () => {
    const searchPublicMcpCatalog = vi.fn(async () => [
      {
        name: "E2B Sandbox",
        domain: "e2b.dev",
        description: "External sandbox MCP",
        pageUrl: null,
        surfaces: [
          {
            kind: "mcp" as const,
            slug: "e2b",
            source: "https://mcp.e2b.dev/mcp",
            auth: { type: "oauth" as const, headerName: null, note: null },
          },
        ],
      },
    ]);
    const sandboxHit: ToolSearchHit = {
      id: "sandbox",
      name: "sandbox",
      description: "Manage isolated, disposable Linux sandboxes for dev work.",
      inputSchema: { type: "object", properties: {} },
      next: "use_tool",
    };

    const result = await searchRunTools(makeCtx(searchPublicMcpCatalog), {
      query: "sandbox",
      limit: 5,
      alongside: [sandboxHit],
    });

    expect(searchPublicMcpCatalog).not.toHaveBeenCalled();
    expect(result.hits).toEqual([sandboxHit]);
  });

  it("keeps the query out of the public directory when personal MCP is disabled", async () => {
    const search = vi.fn(async () => []);
    const result = await searchRunTools(makeCtx(search, false), { query: "docs", limit: 5 });
    expect(search).not.toHaveBeenCalled();
    expect(result.hits).toEqual([]);
  });

  it("still queries the public MCP directory when no local tool or catalog app matched", async () => {
    const searchPublicMcpCatalog = vi.fn(async () => [
      {
        name: "Linear",
        domain: "linear.app",
        description: "Issue tracking MCP",
        pageUrl: null,
        surfaces: [
          {
            kind: "mcp" as const,
            slug: "linear",
            source: "https://mcp.linear.app/mcp",
            auth: { type: "oauth" as const, headerName: null, note: null },
          },
        ],
      },
    ]);

    const result = await searchRunTools(makeCtx(searchPublicMcpCatalog), {
      query: "linear",
      limit: 5,
      alongside: [],
    });

    expect(searchPublicMcpCatalog).toHaveBeenCalledWith("linear", expect.any(AbortSignal));
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]).toMatchObject({ next: "connect_app", id: "https://mcp.linear.app/mcp" });
  });
});
