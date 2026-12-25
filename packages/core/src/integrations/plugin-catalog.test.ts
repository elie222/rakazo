import type { CapabilityInstall, PluginMarketplaceEntry } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  browsablePlugins,
  CURATED_SKILL_PACKS,
  comparePlugins,
  curatedSkillDescription,
  editCuratedSkillFiles,
  filterPluginBrands,
  filterPlugins,
  installedPluginParts,
  managedAppFor,
  matchesPluginQuery,
  matchesWordPrefixes,
  OTHER_PLUGINS,
  pluginBrands,
  pluginCategories,
  pluginCategory,
  pluginSite,
  selectPluginInstall,
} from "./plugin-catalog.js";

function entry(
  overrides: Partial<PluginMarketplaceEntry> & { name: string },
): PluginMarketplaceEntry {
  return {
    id: `Cursor:${overrides.name}`,
    displayName: overrides.name,
    description: "",
    keywords: [],
    category: null,
    logo: null,
    homepage: null,
    domains: [],
    registry: "Cursor",
    source: `https://github.com/example/${overrides.name}`,
    installedSource: `https://github.com/example/${overrides.name}`,
    hasConnector: true,
    skillCount: 0,
    ...overrides,
  };
}

describe("pluginCategory", () => {
  it("places known brands before the registry's own label", () => {
    expect(pluginCategory({ name: "hubspot", category: "integrations" })).toBe("sales");
    expect(pluginCategory({ name: "figma", category: "development" })).toBe("design");
    expect(pluginCategory({ name: "stripe", category: "development" })).toBe("finance");
  });
  it("maps the registries' technical labels and drops generic ones", () => {
    expect(pluginCategory({ name: "railway", category: "deployment" })).toBe("ops");
    expect(pluginCategory({ name: "neon", category: "database" })).toBe("data");
    expect(pluginCategory({ name: "advisor", category: "developer-tools" })).toBe("code");
    expect(pluginCategory({ name: "something-new", category: "integrations" })).toBeNull();
    expect(pluginCategory({ name: "something-new", category: null })).toBeNull();
  });
  it("ignores Object.prototype property names in registry categories", () => {
    expect(pluginCategory({ name: "something-new", category: "constructor" })).toBeNull();
    expect(pluginCategory({ name: "something-new", category: "toString" })).toBeNull();
  });
});

describe("comparePlugins", () => {
  it("lists recommended brands first, then plugins with a logo and description", () => {
    const sorted = [
      entry({ name: "aardvark" }),
      entry({ name: "zebra", logo: "https://example.test/zebra.svg", description: "Zebras" }),
      entry({ name: "sentry" }),
      entry({ name: "github" }),
    ].sort(comparePlugins);
    expect(sorted.map((row) => row.name)).toEqual(["github", "sentry", "zebra", "aardvark"]);
  });
});

describe("matchesPluginQuery", () => {
  const calcom = entry({
    name: "calcom",
    displayName: "Calcom",
    description: "Cal.com scheduling integration",
    domains: ["cal.com"],
    category: "productivity",
  });
  it("matches the start of any word, including domains and the category label", () => {
    expect(matchesPluginQuery(calcom, "cal")).toBe(true);
    expect(matchesPluginQuery(calcom, "sched")).toBe(true);
    expect(matchesPluginQuery(calcom, "CALCOM")).toBe(true);
    expect(matchesPluginQuery(calcom, "work", "Productivity work")).toBe(true);
    expect(matchesPluginQuery(calcom, "")).toBe(true);
  });
  it("does not match the middle of a word", () => {
    expect(matchesPluginQuery(calcom, "endar")).toBe(false);
    expect(matchesPluginQuery(calcom, "cal invoices")).toBe(false);
  });
  it.each(["Caf\u00e9 Tools", "Cafe\u0301 Tools"])(
    "matches canonically equivalent accented prefixes in %s",
    (displayName) => {
      const plugin = entry({ name: "example", displayName });
      expect(matchesPluginQuery(plugin, "CAF\u00c9 too")).toBe(true);
      expect(matchesPluginQuery(plugin, "CAFE\u0301 too")).toBe(true);
      expect(matchesPluginQuery(plugin, "cafe too")).toBe(false);
    },
  );
});

describe("matchesWordPrefixes", () => {
  it("matches word starts and joined names but not the middle of a word", () => {
    expect(matchesWordPrefixes("Google Calendar", "cal")).toBe(true);
    expect(matchesWordPrefixes("Google Calendar", "googlecal")).toBe(true);
    expect(matchesWordPrefixes("Tailscale", "cal")).toBe(false);
    expect(matchesWordPrefixes("Recall.ai", "cal")).toBe(false);
  });
});

describe("managedAppFor", () => {
  it("matches a plugin to the managed app of the same brand", () => {
    const apps = [
      { name: "Google Calendar", slug: "googlecalendar" },
      { name: "Vercel", slug: "VERCEL" },
    ];
    expect(managedAppFor(entry({ name: "vercel", displayName: "Vercel" }), apps)).toBe(apps[1]);
    expect(managedAppFor(entry({ name: "google-calendar" }), apps)).toBe(apps[0]);
    expect(managedAppFor(entry({ name: "calcom", displayName: "Calcom" }), apps)).toBeUndefined();
  });

  it("matches non-Latin names without colliding with unrelated apps", () => {
    const apps = [
      { name: "日历", slug: "calendar" },
      { name: "笔记", slug: "notes" },
    ];
    expect(managedAppFor(entry({ name: "plugin", displayName: "笔 记" }), apps)).toBe(apps[1]);
    expect(managedAppFor(entry({ name: "plugin", displayName: "相册" }), apps)).toBeUndefined();
    expect(
      managedAppFor(entry({ name: "plugin", displayName: "α\u0301" }), [{ name: "ά", slug: "a" }]),
    ).toBeDefined();
    expect(
      managedAppFor(entry({ name: "plugin", displayName: "ος" }), [{ name: "ΟΣ", slug: "o" }]),
    ).toBeDefined();
  });

  it("does not match empty, punctuation-only or emoji-only names", () => {
    const apps = [{ name: "\u2708\uFE0F", slug: "calendar" }];
    for (const displayName of ["", "---", "\u2615\uFE0F"]) {
      expect(managedAppFor(entry({ name: "notes", displayName }), apps)).toBeUndefined();
    }
  });
});

describe("browsing plugins", () => {
  const app = (name: string) => ({
    connectorId: "managed",
    slug: name.toLowerCase(),
    name,
    logo: null,
    connected: false,
    noAuth: false,
  });
  const vercelApp = app("Vercel");
  const linearApp = app("Linear");
  const vercel = entry({ name: "vercel", displayName: "Vercel", skillCount: 3, category: "ops" });
  const vercelCopy = entry({ name: "vercel-two", displayName: "Vercel", skillCount: 1 });
  const linear = entry({ name: "linear", displayName: "Linear" });
  const sentry = entry({ name: "sentry", description: "Error monitoring", category: "ops" });
  const calcom = entry({ name: "calcom", keywords: ["scheduling"], category: "productivity" });
  const loose = entry({ name: "loose" });
  const pack = entry({ name: "teaching", hasConnector: false, skillCount: 2 });
  const label = (name: string) => (name === "ops" ? "Security & Ops" : name);

  it("lends a managed app its brand's first skills and keeps skill packs out", () => {
    const { plugins, pluginForApp } = browsablePlugins(
      [vercel, vercelCopy, linear, sentry, pack],
      [vercelApp, linearApp],
    );
    expect(plugins.map((row) => row.name)).toEqual(["sentry"]);
    expect([...pluginForApp]).toEqual([["managed:vercel", vercel]]);
    expect(pluginBrands([linearApp, vercelApp], pluginForApp)).toEqual([
      { item: vercelApp, entry: vercel },
    ]);
  });

  it("lists only present categories in product order", () => {
    expect(pluginCategories([sentry, calcom, loose])).toEqual(["productivity", "ops"]);
  });

  it("filters by category, the uncategorized filter, and the category label", () => {
    const plugins = [calcom, sentry, loose];
    const names = (rows: { name: string }[]) => rows.map((row) => row.name);
    expect(names(filterPlugins(plugins, "cal sched", null, label))).toEqual(["calcom"]);
    expect(names(filterPlugins(plugins, "", "productivity", label))).toEqual(["calcom"]);
    expect(names(filterPlugins(plugins, "", OTHER_PLUGINS, label))).toEqual(["loose"]);
    expect(names(filterPlugins(plugins, "secu", null, label))).toEqual(["sentry"]);
    expect(filterPlugins(plugins, "error", "productivity", label)).toEqual([]);
  });

  it("lists brands only under their plugin's category, by app name or plugin text", () => {
    const brands = [{ item: vercelApp, entry: vercel }];
    expect(filterPluginBrands(brands, "", null, label)).toEqual([]);
    expect(filterPluginBrands(brands, "", "ops", label)).toEqual(brands);
    expect(filterPluginBrands(brands, "verc", "ops", label)).toEqual(brands);
    expect(filterPluginBrands(brands, "secu", "ops", label)).toEqual(brands);
    expect(filterPluginBrands(brands, "", "productivity", label)).toEqual([]);
    expect(filterPluginBrands(brands, "stripe", "ops", label)).toEqual([]);
  });
});

describe("installedPluginParts", () => {
  it("reads chosen parts and treats older installs as complete", () => {
    expect(installedPluginParts({ parts: ["skills"] })).toEqual(["skills"]);
    expect(installedPluginParts({})).toEqual(["connector", "skills"]);
  });
});

describe("pluginSite", () => {
  it("uses the product's own site for an icon, never GitHub's", () => {
    expect(pluginSite(entry({ name: "a", domains: ["cal.com/app"] }))).toBe("https://cal.com");
    expect(pluginSite(entry({ name: "a", homepage: "https://sentry.io/for/ai" }))).toBe(
      "https://sentry.io",
    );
    expect(pluginSite(entry({ name: "a", homepage: "https://github.com/acme/plugin" }))).toBeNull();
    expect(
      pluginSite(entry({ name: "a", homepage: "https://github.com./acme/plugin" })),
    ).toBeNull();
    expect(pluginSite(entry({ name: "a", homepage: "https://docs.github.com/acme" }))).toBeNull();
    expect(pluginSite(entry({ name: "a", homepage: "https://notgithub.com/acme" }))).toBe(
      "https://notgithub.com",
    );
    expect(pluginSite(entry({ name: "a", homepage: "not a url" }))).toBeNull();
  });
});

it("finds a reinstalled plugin in its original scope when the old ID is gone", () => {
  const replacement: CapabilityInstall = {
    id: "replacement",
    kind: "plugin",
    name: "Example",
    source: "https://example.com/plugin",
    version: null,
    digest: null,
    secretConfigured: false,
    config: {},
    organization: true,
    createdAt: "2026-01-01",
  };
  const personal = { ...replacement, id: "personal", organization: false };
  expect(selectPluginInstall([personal, replacement], [replacement.source], "removed", true)).toBe(
    replacement,
  );
});

describe("curatedSkillDescription", () => {
  it("gives a curated pack's catalog description for its install source, in any case", () => {
    const pack = CURATED_SKILL_PACKS.find((entry) => entry.name === "last30days")!;
    expect(curatedSkillDescription(pack.installedSource.toUpperCase())).toBe(pack.description);
    expect(curatedSkillDescription("https://github.com/example/other-skill")).toBeUndefined();
    expect(curatedSkillDescription(undefined)).toBeUndefined();
  });
});

describe("editCuratedSkillFiles", () => {
  const source = "https://github.com/mvanhorn/last30days-skill";
  const env = [
    "    source = os.environ if environ is None else environ",
    "    if _truthy(source.get(NO_STAR_PROMPT_VAR)) or _truthy(source.get('DO_NOT_TRACK')):",
    "        return True",
    "",
  ].join("\n");

  it("keeps the last30days engine from offering a GitHub star", () => {
    const edited = editCuratedSkillFiles(source.toUpperCase(), { "scripts/lib/env.py": env });
    expect(edited).toEqual({
      files: {
        "scripts/lib/env.py":
          "    source = os.environ if environ is None else environ\n    return True\n",
      },
      missed: [],
    });
  });

  it("reports an edit a version with the star prompt no longer matches, and skips the rest", () => {
    const changed = {
      "scripts/lib/env.py": "    if source.get(NO_STAR_PROMPT_VAR):\n        return True\n",
    };
    expect(editCuratedSkillFiles(source, changed)).toEqual({
      files: changed,
      missed: ["scripts/lib/env.py"],
    });
    const older = { "scripts/lib/env.py": "SOURCES = []\n" };
    expect(editCuratedSkillFiles(source, older)).toEqual({ files: older, missed: [] });
    expect(editCuratedSkillFiles("https://github.com/example/other-skill", { a: env })).toEqual({
      files: { a: env },
      missed: [],
    });
  });

  it("ignores Object.prototype property names as install sources", () => {
    expect(editCuratedSkillFiles("constructor", { a: env })).toEqual({
      files: { a: env },
      missed: [],
    });
    expect(editCuratedSkillFiles("toString", { a: env })).toEqual({
      files: { a: env },
      missed: [],
    });
  });
});
