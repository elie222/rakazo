import type {
  AdapterContext,
  ConnectorCall,
  ConnectorCatalogItem,
  ConnectorTool,
  ManagedConnectorProvider,
  PaidService,
} from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { FakePaidServiceProvider } from "../../payments/paid-services-factory.js";
import { selectBuiltinToolsForRun } from "../../runs/tools/run-tool-selection.js";
import { findTools, partitionTools } from "../builtin-tool-bridge.js";
import {
  catalogEntries,
  executeLazyCatalogControl,
  lazyCatalogTools,
} from "../lazy-tool-catalog.js";
import { appCatalogSource } from "./app-catalog-source.js";
import { connectorCatalogSource } from "./connector-catalog-source.js";
import { paidServiceSource } from "./paid-service-source.js";
import { searchToolSources } from "./tool-search.js";

const context = { signal: new AbortController().signal } as AdapterContext;

const app = (name: string, connected = false): ConnectorCatalogItem => ({
  connectorId: "apps",
  slug: name.toUpperCase().replaceAll(" ", "_"),
  name,
  logo: null,
  connected,
  noAuth: false,
});

const catalogOf = (items: ConnectorCatalogItem[], connectable?: (slug: string) => boolean) =>
  appCatalogSource(
    [
      {
        describe: () => ({ id: "apps" }),
        catalog: async () => items,
      } as never as ManagedConnectorProvider,
    ],
    context,
    connectable,
  );

describe("find_tool", () => {
  it("names an app that is only in the catalog, with connect_app as its next step", async () => {
    const { deferred } = partitionTools(
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: true,
        groupId: null,
        trigger: "user",
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
      }),
    );
    const apps = catalogOf([app("Pagesnap"), app("Gmail", true)]);
    const { result } = await findTools(
      { deferred, search: (request) => searchToolSources([apps], request) },
      { query: "pagesnap screenshot of a web page" },
    );
    expect(result.tools).toContainEqual({
      next: "connect_app",
      app: "PAGESNAP",
      title: "Pagesnap",
      description: "An app the user can connect.",
    });
  });
});

describe("find_tool by name", () => {
  it("finds an app by the slug written in any case, without calling it unknown", async () => {
    const apps = catalogOf([app("Google Sheets")]);
    const { result } = await findTools(
      { deferred: [], search: (request) => searchToolSources([apps], request) },
      { names: ["google_sheets"] },
    );
    expect(result).toEqual({
      tools: [
        {
          next: "connect_app",
          app: "GOOGLE_SHEETS",
          title: "Google Sheets",
          description: "An app the user can connect.",
        },
      ],
    });
  });
});

describe("app catalog source", () => {
  it("reports incomplete results when only the preset catalog fails", async () => {
    const source = appCatalogSource([], context, undefined, async () => {
      throw new Error("Catalog unavailable");
    });
    const result = await searchToolSources([source], { ids: ["notes"] });
    expect(result.unavailableSources).toEqual(["apps"]);
  });

  const apps = catalogOf([
    app("Pagesnap"),
    app("Userback"),
    app("Box"),
    app("Microsoft To Do"),
    app("Monday.com"),
    app("Google Sheets"),
    app("Google Calendar", true),
  ]);

  it("finds the app a request names, and not ones that only share a short word or a substring", async () => {
    const { hits: found } = await apps.search("use the pagesnap tool on my inbox", 5);
    expect(found.map((hit) => hit.name)).toEqual(["Pagesnap"]);
  });

  it("does not offer an app whose name is only part of a word the request uses", async () => {
    expect((await apps.search("use the pagesnapper tool", 5)).hits).toEqual([]);
  });

  it("finds an app whose whole name is a short word", async () => {
    expect((await apps.search("put it in box for me", 5)).hits.map((hit) => hit.name)).toEqual([
      "Box",
    ]);
  });

  it("ranks the app named in full above one sharing a word of its name", async () => {
    const { hits: found } = await apps.search("add to my google calendar", 5);
    expect(found.map((hit) => [hit.name, hit.description])).toEqual([
      ["Google Calendar", "Connected."],
      ["Google Sheets", "An app the user can connect."],
    ]);
  });

  it("finds an app by the id or name find_tool showed", async () => {
    expect((await apps.find(["pagesnap", "google sheets"])).hits.map((hit) => hit.id)).toEqual([
      "PAGESNAP",
      "GOOGLE_SHEETS",
    ]);
  });

  it("finds an app by capability words in its description and returns its summary", async () => {
    const catalog = catalogOf([
      { ...app("Postiz"), description: "Schedule and publish social media posts" },
      { ...app("Postman"), description: "Test and document HTTP APIs" },
      { ...app("Linear"), description: "Manage issues, projects, and cycles" },
    ]);
    const { hits: byCapability } = await catalog.search("publish social media", 5);
    expect(byCapability).toEqual([
      {
        id: "POSTIZ",
        name: "Postiz",
        description: "An app the user can connect. Schedule and publish social media posts",
        next: "connect_app",
      },
    ]);

    // Description matches break ties between name-prefix matches (Postiz vs Postman).
    const { hits: tieBroken } = await catalog.search("post social media", 5);
    expect(tieBroken.map((hit) => hit.name)).toEqual(["Postiz", "Postman"]);

    const { hits: nameOverDescription } = await catalog.search("linear social media", 5);
    expect(nameOverDescription.map((hit) => hit.name)).toEqual(["Linear", "Postiz"]);
  });

  it("ignores stop words in description search", async () => {
    const catalog = catalogOf([
      { ...app("Postiz"), description: "A tool to schedule and publish social media posts" },
    ]);
    expect((await catalog.search("tool with your apps", 5)).hits).toEqual([]);
  });
});

it("offers only apps the member may connect", async () => {
  const apps = catalogOf([app("Gmail"), app("Google Sheets")], (slug) => slug === "GMAIL");
  expect((await apps.search("google sheets gmail", 10)).hits.map((hit) => hit.id)).toEqual([
    "GMAIL",
  ]);
  expect((await apps.find(["google sheets"])).hits).toEqual([]);
});

it("reports an app catalog outage without declaring an unresolved app unknown", async () => {
  const apps = appCatalogSource(
    [
      {
        describe: () => ({ id: "apps" }),
        catalog: async () => {
          throw new Error("Catalog unavailable");
        },
      } as never as ManagedConnectorProvider,
    ],
    context,
  );
  const { result } = await findTools(
    { deferred: [], search: (request) => searchToolSources([apps], request) },
    { names: ["Pagesnap"] },
  );
  expect(result).toEqual({ tools: [], unavailableSources: ["apps"] });
});

describe("app catalog source with an app two catalogs list", () => {
  it("finds the slug only one of them uses", async () => {
    const apps = catalogOf([app("Pagesnap"), { ...app("Pagesnap"), slug: "pagesnap_v2" }]);
    expect((await apps.find(["pagesnap_v2"])).hits.map((hit) => hit.id)).toEqual(["pagesnap_v2"]);
  });
});

describe("paid service search", () => {
  it("exposes a failed source without hiding available tools", async () => {
    const local = {
      name: "local",
      description: "",
      inputSchema: {},
      route: {
        connectorId: "connected",
        toolName: "local",
      },
    };
    const failed = async () => {
      throw new Error("Service unavailable");
    };
    const paid = { label: "paid services", search: failed, find: failed };
    const { result } = await findTools(
      { deferred: [], listed: [local], search: (request) => searchToolSources([paid], request) },
      { query: "local" },
    );
    expect(result).toEqual({
      tools: [{ name: "local", inputSchema: {}, next: "use_tool" }],
      unavailableSources: ["paid services"],
    });
  });

  it("reports an incomplete name lookup while returning the paid service that resolved", async () => {
    const provider = new FakePaidServiceProvider();
    const maps = await provider.describe("maps.places");
    vi.spyOn(provider, "describe").mockImplementation(async (name) => {
      if (name === "unreachable") throw new Error("Service unavailable");
      return name === "maps.places" ? maps : null;
    });
    const paid = paidServiceSource(provider, context, async () => false);
    const { result } = await findTools(
      { deferred: [], search: (request) => searchToolSources([paid], request) },
      { names: ["maps.places", "absent", "unreachable"] },
    );
    expect(result.tools).toMatchObject([{ next: "service_call", service: "maps.places" }]);
    expect(result.unavailableSources).toEqual(["paid services"]);
    expect(result).not.toHaveProperty("unknown");
  });

  it("keeps the paid provider's relevance order for a scoped search", async () => {
    const services = [
      { id: "map-1", name: "Street Atlas", description: "", next: "service_call" as const },
      { id: "map-2", name: "Bookstores", description: "", next: "service_call" as const },
    ];
    const paid = {
      label: "paid services",
      search: async () => ({ hits: services }),
      find: async () => ({ hits: [] }),
    };
    const result = await findTools(
      { deferred: [], search: (request) => searchToolSources([paid], request) },
      { query: "bookstores", source: "paid_services" },
    );
    expect(result.hits).toEqual(services);
  });

  it("returns the callable ID when the requested name is a paid service's title", async () => {
    const service: PaidService = {
      id: "route-17",
      name: "Page Capture",
      description: "Capture a web page.",
      priceUsd: 0.01,
      priceVaries: false,
      method: "GET",
      params: {},
    };
    const source = paidServiceSource(
      {
        id: "test",
        describe: async (id) => (id === service.id ? service : null),
        search: async () => [{ ...service, id: "route-12", name: "Page Capture Pro" }, service],
        call: async () => {
          throw new Error("Unexpected paid call");
        },
      },
      context,
      async () => false,
    );
    expect((await source.find(["Page Capture"])).hits).toMatchObject([
      { id: "route-17", name: "Page Capture", next: "service_call" },
    ]);
  });
});

describe("connector catalog source", () => {
  const calendar: ConnectorTool = {
    name: "mcp__workbench__get_release_calendar",
    description: "Read the team's release calendar.",
    inputSchema: { type: "object", properties: { week: { type: "string" } } },
    route: {
      connectorId: "mcp",
      resourceId: "server-1",
      toolName: "get_release_calendar",
      catalogGroup: "Workbench",
    },
  };
  const entries = catalogEntries([
    calendar,
    {
      ...calendar,
      name: "mcp__workbench__list_boards",
      description: "List boards.",
      route: { ...calendar.route!, toolName: "list_boards" },
    },
  ]);
  const connector = {
    execute: (call: ConnectorCall) =>
      executeLazyCatalogControl(call, entries, async function* () {}),
  };
  const source = connectorCatalogSource(
    connector,
    context,
    lazyCatalogTools("connectors", "mcp", "MCP", entries),
    "run-1",
  );

  it("finds a held-back tool with its parameters and the connector that runs it", async () => {
    expect((await source.search("release calendar", 5)).hits).toEqual([
      {
        id: "server-1:get_release_calendar",
        name: calendar.name,
        description: calendar.description,
        next: "use_tool",
        inputSchema: calendar.inputSchema,
        connectorId: "mcp",
      },
    ]);
    expect(
      (await source.find(["server-1:get_release_calendar"])).hits.map((hit) => hit.id),
    ).toEqual(["server-1:get_release_calendar"]);
  });

  it("finds a source's tools by the source's name", async () => {
    expect((await source.search("Workbench", 5)).hits.map((hit) => hit.name)).toEqual([
      calendar.name,
      "mcp__workbench__list_boards",
    ]);
  });

  it("loads one catalog for all the schemas in a query", async () => {
    const execute = vi.fn(connector.execute);
    const source = connectorCatalogSource(
      { execute },
      context,
      lazyCatalogTools("connectors", "mcp", "MCP", entries),
      "run-1",
    );
    const { hits } = await source.search("Workbench", 5);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(hits.map(({ id, inputSchema }) => [id, inputSchema])).toEqual(
      entries.map(({ id, tool }) => [id, tool.inputSchema]),
    );
  });

  it("reports an unavailable connector catalog while keeping healthy matches", async () => {
    const source = connectorCatalogSource(
      {
        execute: (call: ConnectorCall) =>
          call.route?.connectorId === "installed"
            ? (async function* () {
                yield { type: "error" as const, message: "Server unavailable" };
              })()
            : executeLazyCatalogControl(call, entries, async function* () {}),
      },
      context,
      [
        ...lazyCatalogTools("connectors", "mcp", "MCP", entries),
        ...lazyCatalogTools("installed", "installed", "API", entries),
      ],
      "run-1",
    );
    const result = await searchToolSources([source], { query: "release calendar", limit: 5 });
    expect(result.hits.map((hit) => hit.connectorId)).toEqual(["mcp"]);
    expect(result.unavailableSources).toEqual(["connected tools"]);
  });
});
