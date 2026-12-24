import type { IntegrationCatalogResult, IntegrationCatalogSurface } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  addMenuPresets,
  browseMcpPresets,
  catalogMcpServers,
  isFirstPartyCatalogHost,
  mcpSourcePresetsFor,
  presetsOutsideCatalog,
  signInMcpServers,
} from "./integration-catalog.js";
import { pluginCategories } from "./plugin-catalog.js";

function result(
  name: string,
  surfaces: Array<Pick<IntegrationCatalogSurface, "kind" | "source" | "auth">>,
): IntegrationCatalogResult {
  return {
    domain: `${name}.example`,
    name,
    description: "",
    pageUrl: null,
    surfaces: surfaces.map((surface, index) => ({ slug: `${name}-${index}`, ...surface })),
  };
}

const oauth = { type: "oauth", headerName: null, note: null } as const;

describe("signInMcpServers", () => {
  it("offers remote servers that sign in or need no credential", () => {
    expect(
      signInMcpServers([
        result("Tracker", [
          { kind: "mcp", source: "https://mcp.tracker.example/mcp", auth: oauth },
        ]),
        result("Docs", [
          {
            kind: "mcp",
            source: "https://docs.example/mcp",
            auth: { type: "none", headerName: null, note: null },
          },
        ]),
        result("Notes", [{ kind: "mcp", source: "https://notes.example/mcp", auth: null }]),
      ]),
    ).toEqual([
      { name: "Tracker", endpoint: "https://mcp.tracker.example/mcp" },
      { name: "Docs", endpoint: "https://docs.example/mcp" },
      { name: "Notes", endpoint: "https://notes.example/mcp" },
    ]);
  });

  it("leaves out servers that need a key, plain HTTP, and other surfaces", () => {
    expect(
      signInMcpServers([
        result("Code", [
          {
            kind: "mcp",
            source: "https://code.example/mcp",
            auth: { type: "bearer", headerName: null, note: "Personal token" },
          },
          {
            kind: "mcp",
            source: "https://code.example/keyed",
            auth: { type: "header", headerName: "x-api-key", note: null },
          },
          { kind: "mcp", source: "http://code.example/mcp", auth: oauth },
          { kind: "mcp", source: "https://user:secret@code.example/mcp", auth: oauth },
          { kind: "mcp", source: "https://code.example/mcp#tools", auth: oauth },
          { kind: "openapi", source: "https://code.example/openapi.json", auth: oauth },
          { kind: "mcp", source: null, auth: oauth },
        ]),
      ]),
    ).toEqual([]);
  });

  it("lists a server shared by several results once", () => {
    const surface = {
      kind: "mcp",
      source: "https://mcp.tracker.example/mcp",
      auth: oauth,
    } as const;

    expect(
      signInMcpServers([result("Tracker", [surface]), result("Tracker app", [surface])]),
    ).toEqual([{ name: "Tracker", endpoint: "https://mcp.tracker.example/mcp" }]);
  });
});

describe("mcpSourcePresetsFor", () => {
  const ids = (webOrigin: string) => mcpSourcePresetsFor(webOrigin).map(({ id }) => id);

  it("offers a service that limits sign-in origins only where it signs in", () => {
    expect(ids("https://app.rakazo.com")).toContain("postiz");
    expect(ids("http://127.0.0.1:5173")).toContain("postiz");
    expect(ids("https://rakazo.self-hosted.example")).not.toContain("postiz");
    expect(ids("https://rakazo.self-hosted.example")).toContain("linear");
  });

  it("leaves out an aggregator the deployment already runs as its integration provider", () => {
    expect(ids("https://rakazo.self-hosted.example")).toContain("composio");
    expect(
      mcpSourcePresetsFor("https://rakazo.self-hosted.example", ["composio"]).map(({ id }) => id),
    ).not.toContain("composio");
    expect(ids("https://rakazo.self-hosted.example")).toContain("treg");
    expect(
      mcpSourcePresetsFor("https://rakazo.self-hosted.example", ["treg"]).map(({ id }) => id),
    ).not.toContain("treg");
  });
});

describe("presetsOutsideCatalog", () => {
  it("drops presets the connected-app catalog offers under another spelling", () => {
    const presets = [
      { id: "google-calendar", name: "Google Calendar" },
      { id: "monday", name: "monday.com" },
      { id: "deepwiki", name: "DeepWiki" },
    ];
    const catalog = [
      { slug: "googlecalendar", name: "Calendar" },
      { slug: "monday", name: "Monday" },
      // An account label someone typed never hides a different app.
      { slug: "acme", name: "DeepWiki" },
    ];
    expect(presetsOutsideCatalog(presets, catalog).map(({ id }) => id)).toEqual(["deepwiki"]);
  });
});

describe("browseMcpPresets", () => {
  const presets = [
    { id: "a", name: "Tracker", featured: true },
    { id: "b", name: "Scheduler" },
  ];

  it("shows featured presets while browsing and any match while searching", () => {
    expect(browseMcpPresets(presets, " ").map(({ id }) => id)).toEqual(["a"]);
    expect(browseMcpPresets(presets, "sched").map(({ id }) => id)).toEqual(["b"]);
    expect(browseMcpPresets(presets, "", { catalogEmpty: true })).toHaveLength(2);
  });

  it("shows a built-in design app in All, category browsing without plugins, and full-name search", () => {
    const presets = mcpSourcePresetsFor("https://rakazo.example.test");
    const matches = browseMcpPresets(presets, "Paper Design");
    expect(browseMcpPresets(presets, "paper-design")).toEqual(matches);
    expect(matches).toMatchObject([
      { url: "https://mcp.paper.design", directSignIn: true, signIn: true },
    ]);
    expect(browseMcpPresets(presets, "")).toContain(matches[0]);
    expect(pluginCategories([], presets)).toContain("design");
    expect(browseMcpPresets(presets, "PAPER", { category: "design" })).toEqual(matches);
    expect(browseMcpPresets(presets, "", { category: "design" })).toContain(matches[0]);
    expect(browseMcpPresets(presets, "Paper", { category: "code" })).toEqual([]);
  });
});

describe("addMenuPresets", () => {
  it("keeps only editable-URL presets so fixed-URL apps are not duplicated from the main list", () => {
    const presets = [
      { id: "gmail", featured: true, url: "https://gmailmcp.googleapis.com/mcp/v1" },
      { id: "stripe", url: "https://mcp.stripe.com" },
      { id: "executor", defaultUrl: "https://mcp.executor.sh/mcp" },
    ];
    expect(addMenuPresets(presets).map(({ id }) => id)).toEqual(["executor"]);
  });
});

describe("isFirstPartyCatalogHost", () => {
  it("accepts exact domain and subdomains over HTTPS and rejects lookalikes and third-party hosts", () => {
    expect(isFirstPartyCatalogHost("https://linear.app/mcp", "linear.app")).toBe(true);
    expect(isFirstPartyCatalogHost("https://mcp.linear.app/mcp", "linear.app")).toBe(true);
    expect(
      isFirstPartyCatalogHost("https://ai-inc.mailchimp.com/claude/mcp/v2", "mailchimp.com"),
    ).toBe(true);
    expect(isFirstPartyCatalogHost("https://evil-linear.app/mcp", "linear.app")).toBe(false);
    expect(isFirstPartyCatalogHost("https://linear.app.evil.example/mcp", "linear.app")).toBe(
      false,
    );
    expect(isFirstPartyCatalogHost("http://mcp.linear.app/mcp", "linear.app")).toBe(false);
    expect(isFirstPartyCatalogHost("https://mcp.thirdparty.example/linear", "linear.app")).toBe(
      false,
    );
  });

  it("filters out third-party hosts when firstPartyOnly is set", () => {
    const entries: IntegrationCatalogResult[] = [
      {
        domain: "linear.app",
        name: "Linear",
        description: "",
        pageUrl: null,
        surfaces: [
          {
            kind: "mcp",
            slug: "linear-official",
            source: "https://mcp.linear.app/mcp",
            auth: oauth,
          },
          {
            kind: "mcp",
            slug: "linear-community",
            source: "https://mcp.community.example/linear",
            auth: oauth,
          },
        ],
      },
    ];
    expect(catalogMcpServers(entries, { firstPartyOnly: true })).toEqual([
      { name: "Linear", source: "https://mcp.linear.app/mcp", auth: oauth },
    ]);
  });
});
