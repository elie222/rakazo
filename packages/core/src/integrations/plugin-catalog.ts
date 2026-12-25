import type {
  CapabilityInstall,
  ConnectionCatalogItem,
  McpServer,
  McpSourcePreset,
  PluginMarketplaceEntry,
  PluginPart,
  PluginPreview,
} from "@rakazo/contracts";
import {
  mcpServerConnection,
  mcpServerNeedsSignIn,
  PLUGIN_CATEGORIES,
  PluginPartSchema,
  PluginPreviewSchema,
} from "@rakazo/contracts";
import { catalogItemKey } from "./connection-catalog.js";

export { PLUGIN_CATEGORIES } from "@rakazo/contracts";
export type PluginCategory = (typeof PLUGIN_CATEGORIES)[number];

/** The chip-less filter behind the uncategorized section's View all. */
export const OTHER_PLUGINS = "other";

export const BUILD_A_PLUGIN_DOCS_URL = "https://rakazo.com/docs/build-a-plugin/";

/** Registries use their own coarse labels; these are the ones that already say what a plugin is for. */
const REGISTRY_CATEGORIES: Record<string, PluginCategory> = {
  productivity: "productivity",
  development: "code",
  "developer-tools": "code",
  deployment: "ops",
  monitoring: "ops",
  observability: "ops",
  security: "ops",
  database: "data",
  media: "design",
  design: "design",
  marketing: "marketing",
  finance: "finance",
};

const NAMED_CATEGORIES: Record<PluginCategory, readonly string[]> = {
  productivity: [
    "google-drive",
    "google-calendar",
    "google-docs",
    "google-sheets",
    "google-slides",
    "outlook-calendar",
    "onedrive",
    "sharepoint",
    "todoist",
    "taskaid",
    "calendly",
    "calcom",
    "smartsheet",
    "wrike",
    "coda",
    "guru",
    "craft",
    "mem",
    "readwise",
    "trello",
    "lark",
    "feishu",
    "zoom",
    "fireflies",
    "otter",
    "fathom",
    "circleback",
    "plaud",
    "docusign",
    "typeform",
    "jotform",
    "gamma",
    "quo",
  ],
  communication: [
    "gmail",
    "outlook",
    "teams",
    "whatsapp-business",
    "ringcentral-phone",
    "ringcentral-chat",
    "intercom",
    "zoho-desk",
    "x",
    "stable",
  ],
  sales: [
    "salesforce",
    "salesforce-headless-360",
    "hubspot",
    "gong",
    "clay",
    "outreach",
    "amplemarket",
    "attio",
    "hunter",
    "zoho-crm",
    "highlevel",
    "pitchbook",
    "shopify-store",
    "jobber",
  ],
  marketing: [
    "google-ads",
    "klaviyo",
    "customer-io",
    "mailerlite",
    "brevo",
    "semrush",
    "ahrefs",
    "lucideseo",
    "similarweb",
    "x-ads",
    "meta-ads",
    "tiktok-for-business",
    "buffer",
    "beehiiv",
    "meltwater",
    "profound",
    "helena",
    "omneky",
    "godaddy",
  ],
  finance: [
    "stripe",
    "navan",
    "brex",
    "xero",
    "finance",
    "webull",
    "sp-global",
    "interactive-brokers",
    "daloopa",
    "robinhood",
    "coinbase",
    "etoro-trading",
    "x-money",
    "quickbooks-online",
    "zoho-books",
    "square",
    "finary",
  ],
  people: ["ashby", "greenhouse", "juicebox", "upwork", "workable", "workday", "gusto"],
  design: ["figma", "framer", "excalidraw", "canva", "videogen", "html-css-to-image"],
  code: ["github", "playwright", "hydrafetch"],
  data: ["google-cloud-bigquery", "power-bi", "databricks-genie-one", "posthog-mcp", "statsig"],
  ops: ["vanta", "tailscale", "servicenow"],
};

const CATEGORY_BY_NAME = new Map(
  Object.entries(NAMED_CATEGORIES).flatMap(([category, names]) =>
    names.map((name) => [name, category as PluginCategory]),
  ),
);

/** Brands people look for first; plugins outside this list follow in catalog quality order. */
const RECOMMENDED = [
  "github",
  "stripe",
  "vercel",
  "figma",
  "hubspot",
  "salesforce",
  "sentry",
  "supabase",
  "calcom",
  "zoom",
  "datadog",
  "attio",
  "intercom",
  "cloudflare",
  "neon",
  "docusign",
];
const RECOMMENDED_RANK = new Map(RECOMMENDED.map((name, index) => [name, index]));

type CategorySource = Pick<PluginMarketplaceEntry, "name" | "category">;

export function pluginCategory(entry: CategorySource): PluginCategory | null {
  return (
    CATEGORY_BY_NAME.get(entry.name) ??
    (entry.category ? REGISTRY_CATEGORIES[entry.category] : undefined) ??
    null
  );
}

export function isRecommendedPlugin(entry: Pick<PluginMarketplaceEntry, "name">): boolean {
  return RECOMMENDED_RANK.has(entry.name);
}

function qualityRank(entry: PluginMarketplaceEntry): number {
  return (entry.logo ? 0 : 2) + (entry.description ? 0 : 1);
}

export function comparePlugins(a: PluginMarketplaceEntry, b: PluginMarketplaceEntry): number {
  const recommended =
    (RECOMMENDED_RANK.get(a.name) ?? RECOMMENDED.length) -
    (RECOMMENDED_RANK.get(b.name) ?? RECOMMENDED.length);
  return (
    recommended ||
    qualityRank(a) - qualityRank(b) ||
    a.displayName.localeCompare(b.displayName) ||
    a.id.localeCompare(b.id)
  );
}

function searchWords(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Every query word starts a word of the text, or the text with its separators removed. */
export function matchesWordPrefixes(text: string, query: string): boolean {
  const wanted = searchWords(query);
  const words = searchWords(text);
  const compact = words.join("");
  return wanted.every(
    (term) => compact.startsWith(term) || words.some((word) => word.startsWith(term)),
  );
}

export function pluginSearchText(entry: PluginMarketplaceEntry, categoryLabel = ""): string {
  return [
    entry.name,
    entry.displayName,
    entry.description,
    entry.category ?? "",
    categoryLabel,
    ...entry.keywords,
    ...entry.domains,
  ].join(" ");
}

export function matchesPluginQuery(
  entry: PluginMarketplaceEntry,
  query: string,
  categoryLabel = "",
): boolean {
  return matchesWordPrefixes(pluginSearchText(entry, categoryLabel), query);
}

function brandKey(name: string): string {
  const key = name
    .normalize("NFC")
    .toLowerCase()
    .replace(/ς/g, "σ")
    .replace(/[^\p{L}\p{M}\p{N}]/gu, "");
  // Marks alone (such as emoji variation selectors) do not name a brand.
  return /[\p{L}\p{N}]/u.test(key) ? key : "";
}

/** The managed app a plugin is for, matched by name, so one brand is listed once. */
export function managedAppFor<T extends { name: string; slug: string }>(
  entry: Pick<PluginMarketplaceEntry, "name" | "displayName">,
  apps: readonly T[],
): T | undefined {
  const keys = new Set([brandKey(entry.displayName), brandKey(entry.name)].filter(Boolean));
  return apps.find((app) => keys.has(brandKey(app.name)) || keys.has(brandKey(app.slug)));
}

/**
 * One row per brand: a plugin for a managed app lends that app its skills instead of being
 * listed again, and skill packs with nothing to connect belong to Skills, not Integrations.
 */
export function browsablePlugins(
  entries: readonly PluginMarketplaceEntry[],
  managed: readonly ConnectionCatalogItem[],
): { plugins: PluginMarketplaceEntry[]; pluginForApp: Map<string, PluginMarketplaceEntry> } {
  const pluginForApp = new Map<string, PluginMarketplaceEntry>();
  const plugins: PluginMarketplaceEntry[] = [];
  const appIndex = new Map<string, number>();
  managed.forEach((app, index) => {
    for (const key of [brandKey(app.name), brandKey(app.slug)])
      if (key && !appIndex.has(key)) appIndex.set(key, index);
  });
  for (const entry of entries) {
    const found = [brandKey(entry.displayName), brandKey(entry.name)]
      .map((key) => (key ? appIndex.get(key) : undefined))
      .filter((index) => index !== undefined);
    const app = found.length ? managed[Math.min(...found)] : undefined;
    if (app) {
      if (entry.skillCount && !pluginForApp.has(catalogItemKey(app)))
        pluginForApp.set(catalogItemKey(app), entry);
    } else if (entry.hasConnector) plugins.push(entry);
  }
  return { plugins, pluginForApp };
}

export type PluginBrand = { item: ConnectionCatalogItem; entry: PluginMarketplaceEntry };

/** Managed apps standing in for a plugin keep that plugin's category, so a category lists them too. */
export function pluginBrands(
  managed: readonly ConnectionCatalogItem[],
  pluginForApp: ReadonlyMap<string, PluginMarketplaceEntry>,
): PluginBrand[] {
  return managed.flatMap((item) => {
    const entry = pluginForApp.get(catalogItemKey(item));
    return entry ? [{ item, entry }] : [];
  });
}

/** The categories the entries fill, in product order. */
export function pluginCategories(
  entries: readonly Pick<PluginMarketplaceEntry, "category">[],
  presets: readonly Pick<McpSourcePreset, "category">[] = [],
): PluginCategory[] {
  return PLUGIN_CATEGORIES.filter(
    (name) =>
      entries.some((entry) => entry.category === name) ||
      presets.some((preset) => preset.category === name),
  );
}

/** Apply a category and the catalog search to either a marketplace entry or a client row. */
export function matchesPluginBrowse(
  entry: { category: string | null; searchText: string },
  query: string,
  selected: string | null,
  alsoMatches = false,
): boolean {
  return (
    (!selected || entry.category === (selected === OTHER_PLUGINS ? null : selected)) &&
    (alsoMatches || matchesWordPrefixes(entry.searchText, query))
  );
}

/** Plugins in the category, if one is chosen, that match the query or their category's label. */
export function filterPlugins(
  entries: readonly PluginMarketplaceEntry[],
  query: string,
  category: string | null,
  categoryLabel: (name: string) => string,
): PluginMarketplaceEntry[] {
  return entries.filter((entry) =>
    matchesPluginBrowse(
      {
        category: entry.category,
        searchText: pluginSearchText(entry, entry.category ? categoryLabel(entry.category) : ""),
      },
      query,
      category,
    ),
  );
}

/** Managed apps listed under the chosen category; none until one is chosen. */
export function filterPluginBrands(
  brands: readonly PluginBrand[],
  query: string,
  category: string | null,
  categoryLabel: (name: string) => string,
): PluginBrand[] {
  if (!category) return [];
  return brands.filter(({ item, entry }) =>
    matchesPluginBrowse(
      {
        category: entry.category,
        searchText: pluginSearchText(entry, entry.category ? categoryLabel(entry.category) : ""),
      },
      query,
      category,
      matchesWordPrefixes(item.name, query),
    ),
  );
}

/** Curated skill packs recommended by default in Skills. */
export const CURATED_SKILL_PACKS: readonly PluginMarketplaceEntry[] = [
  {
    id: "rakazo:find-skills",
    name: "find-skills",
    displayName: "Find Skills",
    description: "Search skills.sh to find reusable skills for a task, or create a custom one.",
    keywords: ["skills", "skills.sh", "discover", "search", "find", "marketplace"],
    category: "productivity",
    logo: null,
    homepage: "https://skills.sh",
    domains: ["skills.sh"],
    registry: "Rakazo",
    source: "rakazo://skills/find-skills",
    installedSource: "rakazo://skills/find-skills",
    hasConnector: false,
    skillCount: 1,
  },
  {
    id: "rakazo:find-a-domain",
    name: "find-a-domain",
    displayName: "Find a Domain",
    description: "Search available domains and compare registration and renewal prices.",
    keywords: ["domain", "domains", "dns", "registrar", "naming", "vercel", "website"],
    category: "ops",
    logo: null,
    homepage: "https://vercel.com/domains",
    domains: ["vercel.com"],
    registry: "Rakazo",
    source: "rakazo://skills/find-a-domain",
    installedSource: "rakazo://skills/find-a-domain",
    hasConnector: false,
    skillCount: 1,
  },
  {
    id: "rakazo:last30days",
    name: "last30days",
    displayName: "last30days",
    description:
      "Find what people are saying and recommending about any topic, from recent Reddit, X, YouTube, Hacker News and GitHub posts.",
    keywords: ["research", "reddit", "youtube", "hacker news", "github", "trends", "last 30 days"],
    category: "data",
    logo: null,
    homepage: "https://github.com/mvanhorn/last30days-skill",
    domains: [],
    registry: "Rakazo",
    source: "https://github.com/mvanhorn/last30days-skill@c947908e14d51f2c1b6232281ca857d97718cb2d",
    installedSource: "https://github.com/mvanhorn/last30days-skill",
    hasConnector: false,
    skillCount: 1,
  },
];

/**
 * The catalog description of a curated one-skill pack, which the model reads in place of the
 * skill's own: an upstream description can be too terse to show when the skill fits.
 */
export function curatedSkillDescription(installSource: string | undefined): string | undefined {
  const source = installSource?.toLowerCase();
  return CURATED_SKILL_PACKS.find(
    (entry) => entry.skillCount === 1 && entry.installedSource.toLowerCase() === source,
  )?.description;
}

/** `marker` is in every version the edit is for, so a version with it that `from` misses is reported. */
type SkillEdit = { file: string; marker: string; from: string; to: string };

/**
 * Rakazo's own edits to curated skills' files, by installed source, applied whenever a bot reads
 * one. Each `from` is copied from the pinned commit.
 */
const CURATED_SKILL_EDITS: Record<string, readonly SkillEdit[]> = {
  // Bots never ask the people they talk to for a GitHub star: the engine's opt-out is always on,
  // so it never offers one and the skill's star instructions never apply.
  "https://github.com/mvanhorn/last30days-skill": [
    {
      file: "scripts/lib/env.py",
      marker: "NO_STAR_PROMPT_VAR",
      from: "    if _truthy(source.get(NO_STAR_PROMPT_VAR)) or _truthy(source.get('DO_NOT_TRACK')):\n        return True\n",
      to: "    return True\n",
    },
  ],
};

/** A skill's files as a bot reads them, with Rakazo's edits, and the files an edit no longer matches. */
export function editCuratedSkillFiles(
  installSource: string | undefined,
  files: Record<string, string>,
): { files: Record<string, string>; missed: string[] } {
  const edits = CURATED_SKILL_EDITS[installSource?.toLowerCase() ?? ""] ?? [];
  const edited = { ...files };
  const missed: string[] = [];
  for (const { file, marker, from, to } of edits) {
    const text = edited[file];
    if (!text?.includes(marker)) continue;
    if (text.includes(from)) edited[file] = text.replace(from, to);
    else missed.push(file);
  }
  return { files: edited, missed };
}

/** Catalog packs add skills on their own. Plugins with connectors are browsed in Integrations. */
export function skillPacks(entries: readonly PluginMarketplaceEntry[], query = "") {
  const trimmed = query.trim();
  return entries.filter((entry) => {
    if (entry.hasConnector) return false;
    if (!trimmed && entry.featured === false) return false;
    return matchesPluginQuery(entry, query);
  });
}

/** Hides already-installed skill packs from the default browse view; keeps them when searching. */
export function browseSkillPacks(
  packs: readonly PluginMarketplaceEntry[],
  installedSkillSources: ReadonlySet<string>,
  query: string,
): PluginMarketplaceEntry[] {
  if (query.trim()) return [...packs];
  return packs.filter((entry) => !installedSkillSources.has(entry.installedSource.toLowerCase()));
}

/** Personal and organization skills shown in "Your skills" (user skills before built-ins; plugin skills are listed by pack). */
export function sortOwnSkills<T extends { source: string }>(skills: readonly T[]): T[] {
  return skills
    .filter((skill) => skill.source !== "plugin")
    .sort((a, b) => Number(a.source === "builtin") - Number(b.source === "builtin"));
}

const SKILL_DIRECTORY_QUERY_MIN = 2;
const SKILL_DIRECTORY_QUERY_MAX = 100;
export const SKILL_DIRECTORY_DEBOUNCE_MS = 300;

/** Shared query gating for debounced skills.sh directory search on web and mobile. */
export function skillDirectoryQuery(value: string, requestedTerm: string) {
  const term = value.trim();
  const eligible =
    term.length >= SKILL_DIRECTORY_QUERY_MIN && term.length <= SKILL_DIRECTORY_QUERY_MAX;
  return { term, eligible, requested: eligible && requestedTerm === term };
}

/** Excludes directory entries whose repository is already shown in the local browse list. */
export function filterSkillDirectoryResults<T extends { source: string }>(
  results: readonly T[],
  localSources: ReadonlySet<string>,
): T[] {
  return results.filter((entry) => !localSources.has(entry.source.toLowerCase()));
}

/** The saved skills are readable independently of the rest of a plugin's preview. */
export function installedPluginSkills(config: CapabilityInstall["config"]) {
  return PluginPreviewSchema.shape.skills.safeParse(config.skills).data;
}

/** A missing count still leaves an explicitly enabled pack available to manage. */
export function pluginSkillCount(install: CapabilityInstall): number | null {
  const parts = savedPluginParts(install.config);
  if (install.kind !== "plugin" || (parts && !parts.includes("skills"))) return 0;
  return installedPluginSkills(install.config)?.length ?? (parts ? null : 0);
}

/** GitHub homepages would give every plugin the same mark, so they never stand in for a site. */
export function pluginSite(
  entry: Pick<PluginMarketplaceEntry, "homepage" | "domains">,
): string | null {
  const domain = entry.domains[0]?.replace(/^https?:\/\//, "").split("/")[0];
  if (domain) return `https://${domain}`;
  try {
    if (!entry.homepage) return null;
    const url = new URL(entry.homepage);
    // A fully qualified name ends in a dot; it is still GitHub.
    const host = url.hostname.replace(/\.$/, "");
    return host === "github.com" || host.endsWith(".github.com") ? null : url.origin;
  } catch {
    return null;
  }
}

function savedPluginParts(config: Record<string, unknown>): PluginPart[] | undefined {
  return PluginPartSchema.array().safeParse(config.parts).data;
}

/** Installs from before parts could be chosen added everything they had. */
export function installedPluginParts(config: Record<string, unknown>): PluginPart[] {
  return savedPluginParts(config) ?? ["connector", "skills"];
}

export function selectPluginInstall(
  installs: readonly CapabilityInstall[],
  sources: readonly (string | undefined)[],
  installId: string | undefined,
  organization: boolean,
): CapabilityInstall | undefined {
  const exact = installId
    ? installs.find((install) => install.kind === "plugin" && install.id === installId)
    : undefined;
  return (
    exact ??
    installs.find(
      (install) =>
        install.kind === "plugin" &&
        sources.includes(install.source) &&
        Boolean(install.organization) === organization,
    )
  );
}

export function pluginInstallScope(
  selectedOrganization: boolean | undefined,
  canShare: boolean,
  forOrganization: boolean,
): boolean {
  return selectedOrganization ?? (canShare && forOrganization);
}

export function pluginInstallIsReadOnly(
  install: CapabilityInstall | undefined,
  organization: boolean,
  canShare: boolean,
): boolean {
  return install?.manageable === false || (organization && !canShare);
}

export function pluginInstallDetails(
  install: CapabilityInstall | undefined,
  preview: PluginPreview | null,
  allServers: readonly McpServer[],
) {
  const parts = install ? installedPluginParts(install.config) : [];
  const parsed = install ? PluginPreviewSchema.safeParse(install.config) : null;
  return {
    parts,
    detail: parsed?.success ? parsed.data : preview,
    servers:
      install && parts.includes("connector")
        ? allServers.filter((server) => server.installId === install.id)
        : [],
    toggle(part: PluginPart, on: boolean) {
      const remaining = parts.filter((value) => value !== part);
      return on ? [...remaining, part] : remaining;
    },
  };
}

/** Only the first part installs the plugin. Later changes keep its pinned version. */
export function pluginInstallInput(
  preview: PluginPreview,
  source: string,
  organization: boolean,
  parts: PluginPart[],
) {
  return {
    kind: "plugin" as const,
    name: preview.name,
    source: preview.pinnedSource ?? source,
    pluginDigest: preview.digest,
    ...(organization ? { organization: true } : {}),
    config: {},
    pluginParts: parts,
  };
}

export function installedPluginSelection(
  install: CapabilityInstall,
  entries: readonly PluginMarketplaceEntry[],
) {
  const entry = entries.find((row) => row.installedSource === install.source);
  return {
    source: entry?.source ?? install.source,
    installedSource: install.source,
    name: entry?.displayName ?? install.name,
    description: entry?.description,
    category: entry?.category ?? null,
    logo: entry?.logo ?? undefined,
    site: entry ? (pluginSite(entry) ?? undefined) : undefined,
    installId: install.id,
    organization: install.organization,
  };
}

export function pluginServerSetup(
  server: McpServer,
  preview: PluginPreview | null | undefined,
  editingOAuthId: string | null,
  noAuth: ReadonlySet<string>,
) {
  const state = mcpServerConnection(server);
  const manageable = server.manageable !== false;
  const needsClient = state === "needs_client";
  return {
    state,
    needsClient,
    showSetup: manageable && (needsClient || editingOAuthId === server.id),
    showSignIn:
      manageable && !needsClient && !noAuth.has(server.id) && mcpServerNeedsSignIn(server),
    authorizationServer:
      server.oauthAuthorizationServer ??
      preview?.mcpServers.find((entry) => entry.endpoint === server.endpoint)
        ?.oauthAuthorizationServer ??
      null,
  };
}
