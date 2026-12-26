import type { IntegrationCatalogResult, IntegrationCatalogSurface } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  addedMcpEndpoints,
  addMenuPresets,
  browseMcpPresets,
  catalogMcpServers,
  filterCatalogResultsForOrigin,
  isFirstPartyCatalogHost,
  mcpSourcePresetsFor,
  presetAuth,
  presetsOutsideCatalog,
  signInMcpServers,
} from "./integration-catalog.js";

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

  it("offers Postiz MCP OAuth where approved and Postiz Public API on ordinary self-hosts", () => {
    const hosted = mcpSourcePresetsFor("https://app.rakazo.com");
    expect(hosted.find(({ id }) => id === "postiz")).toMatchObject({
      name: "Postiz",
      url: "https://api.postiz.com/mcp-oauth-dynamic",
      signIn: true,
    });
    expect(hosted.map(({ id }) => id)).not.toContain("postiz-api");

    const loopback = mcpSourcePresetsFor("http://127.0.0.1:5173");
    expect(loopback.map(({ id }) => id)).toContain("postiz");
    expect(loopback.map(({ id }) => id)).not.toContain("postiz-api");

    const selfHosted = mcpSourcePresetsFor("https://rakazo.self-hosted.example");
    expect(selfHosted.map(({ id }) => id)).not.toContain("postiz");
    const postizApi = selfHosted.find(({ id }) => id === "postiz-api");
    expect(postizApi).toMatchObject({
      id: "postiz-api",
      name: "Postiz",
      kind: "api",
      url: "https://api.postiz.com/public/v1",
      credentialHelpUrl: "https://platform.postiz.com/settings",
    });
    expect(postizApi?.signIn).toBeUndefined();
    expect(presetAuth(postizApi ?? null)).toBe("header");
    expect(selfHosted.map(({ id }) => id)).toContain("linear");
  });

  it("offers PostOnce only where its sign-in is approved", () => {
    expect(ids("https://app.rakazo.com")).toContain("postonce");
    expect(ids("http://127.0.0.1:5173")).toContain("postonce");
    expect(ids("https://rakazo.self-hosted.example")).not.toContain("postonce");
  });

  it("marks installed built-in API sources as added endpoints", () => {
    expect(
      addedMcpEndpoints([{ kind: "api", source: "https://api.postiz.com/public/v1" }], []).has(
        "https://api.postiz.com/public/v1",
      ),
    ).toBe(true);
  });

  it("suppresses Postiz MCP surfaces from default catalog discovery on ordinary self-hosts only", () => {
    const catalog: IntegrationCatalogResult[] = [
      {
        domain: "postiz.com",
        name: "Postiz",
        description: "Schedule posts",
        pageUrl: null,
        surfaces: [
          {
            kind: "mcp",
            slug: "postiz-oauth",
            source: "https://api.postiz.com/mcp-oauth-dynamic",
            auth: oauth,
          },
          {
            kind: "mcp",
            slug: "postiz-mcp-oauth",
            source: "https://mcp.postiz.com/mcp-oauth-dynamic",
            auth: oauth,
          },
          {
            kind: "mcp",
            slug: "postiz-mcp",
            source: "https://mcp.postiz.com/mcp",
            auth: { type: "bearer", headerName: null, note: null },
          },
          {
            kind: "openapi",
            slug: "postiz-openapi",
            source: "https://docs.postiz.com/public-api/openapi.json",
            auth: { type: "header", headerName: "Authorization", note: null },
          },
        ],
      },
      result("Linear", [{ kind: "mcp", source: "https://mcp.linear.app/mcp", auth: oauth }]),
    ];

    const selfHosted = filterCatalogResultsForOrigin(catalog, "https://rakazo.self-hosted.example");
    expect(catalogMcpServers(selfHosted)).toEqual([
      { name: "Linear", source: "https://mcp.linear.app/mcp", auth: oauth },
    ]);
    expect(selfHosted.find(({ domain }) => domain === "postiz.com")?.surfaces).toEqual([
      {
        kind: "openapi",
        slug: "postiz-openapi",
        source: "https://docs.postiz.com/public-api/openapi.json",
        auth: { type: "header", headerName: "Authorization", note: null },
      },
    ]);

    // Hosted and loopback deployments keep the approved OAuth MCP discovery surfaces.
    expect(
      catalogMcpServers(filterCatalogResultsForOrigin(catalog, "https://app.rakazo.com")).map(
        ({ source }) => source,
      ),
    ).toContain("https://api.postiz.com/mcp-oauth-dynamic");
    expect(
      catalogMcpServers(filterCatalogResultsForOrigin(catalog, "http://127.0.0.1:5173")).map(
        ({ source }) => source,
      ),
    ).toContain("https://api.postiz.com/mcp-oauth-dynamic");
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
