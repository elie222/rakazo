import type {
  CapabilityInstall,
  IntegrationCatalogResult,
  IntegrationCatalogSurface,
  McpServer,
  McpSourcePreset,
} from "@rakazo/contracts";
import {
  CATALOG_SEARCH_QUERY_MAX_LENGTH,
  CATALOG_SEARCH_QUERY_MIN_LENGTH,
  isLoopbackHost,
  McpRemoteEndpointSchema,
} from "@rakazo/contracts";
import { MCP_SOURCE_PRESETS, publicSourcePreset } from "./mcp-source-presets.js";

function canUseSignInOrigins(webOrigin: string, signInOrigins?: readonly string[]): boolean {
  if (!signInOrigins) return true;
  const { origin, hostname } = new URL(webOrigin);
  return signInOrigins.includes(origin) || isLoopbackHost(hostname);
}

function normalizedMcpUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function restrictedMcpRulesFor(webOrigin: string) {
  const endpoints = new Set<string>();
  const mcpPrefixes: Array<{ origin: string; path: string }> = [];
  for (const preset of MCP_SOURCE_PRESETS) {
    if (!preset.signInOrigins || canUseSignInOrigins(webOrigin, preset.signInOrigins)) continue;
    for (const candidate of [
      preset.url,
      preset.defaultUrl,
      ...(preset.restrictedMcpEndpoints ?? []),
    ]) {
      const parsed = candidate ? normalizedMcpUrl(candidate) : null;
      if (!parsed) continue;
      const pathname = parsed.pathname.replace(/\/+$/, "");
      endpoints.add(`${parsed.origin}${pathname}`);
      if (pathname === "/mcp" || pathname.startsWith("/mcp-")) {
        mcpPrefixes.push({ origin: parsed.origin, path: pathname });
      }
    }
  }
  return { endpoints, mcpPrefixes };
}

/** Suppresses default catalog MCP surfaces whose sign-in redirect domain is not approved for `webOrigin`. */
export function filterCatalogResultsForOrigin(
  results: readonly IntegrationCatalogResult[],
  webOrigin: string,
): IntegrationCatalogResult[] {
  const { endpoints, mcpPrefixes } = restrictedMcpRulesFor(webOrigin);
  if (endpoints.size === 0) return [...results];
  const isSuppressed = (surface: IntegrationCatalogSurface): boolean => {
    if (surface.kind !== "mcp" || !surface.source) return false;
    const parsed = normalizedMcpUrl(surface.source);
    if (!parsed) return false;
    const pathname = parsed.pathname.replace(/\/+$/, "");
    if (endpoints.has(`${parsed.origin}${pathname}`)) return true;
    return mcpPrefixes.some(
      (rule) =>
        parsed.origin === rule.origin &&
        (pathname === rule.path || pathname.startsWith(`${rule.path}/`)),
    );
  };
  return results.flatMap((entry) => {
    const surfaces = entry.surfaces.filter((surface) => !isSuppressed(surface));
    return surfaces.length === entry.surfaces.length
      ? [entry]
      : surfaces.length > 0
        ? [{ ...entry, surfaces }]
        : [];
  });
}

/** The presets a deployment at `webOrigin` can connect, given the integration providers it has
 * configured. */
export function mcpSourcePresetsFor(
  webOrigin: string,
  configuredProviders: readonly string[] = [],
): McpSourcePreset[] {
  const byId = new Map(MCP_SOURCE_PRESETS.map((preset) => [preset.id, preset]));
  return MCP_SOURCE_PRESETS.flatMap((preset) => {
    if (preset.replacedBy && configuredProviders.includes(preset.replacedBy)) return [];
    if (preset.fallbackFor) {
      const primary = byId.get(preset.fallbackFor);
      if (!primary) return [];
      if (primary.replacedBy && configuredProviders.includes(primary.replacedBy)) return [];
      if (canUseSignInOrigins(webOrigin, primary.signInOrigins)) return [];
    } else if (!canUseSignInOrigins(webOrigin, preset.signInOrigins)) {
      return [];
    }
    return [publicSourcePreset(preset)];
  });
}

const catalogKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Presets for services the connected-app catalog does not already offer. Only the catalog's app
 * ids are compared: a row's name can be an account label someone typed. */
export function presetsOutsideCatalog<T extends Pick<McpSourcePreset, "id" | "name">>(
  presets: readonly T[],
  catalog: readonly { slug: string }[],
): T[] {
  const offered = new Set(catalog.map(({ slug }) => catalogKey(slug)));
  return presets.filter(
    ({ id, name }) => !offered.has(catalogKey(id)) && !offered.has(catalogKey(name)),
  );
}

export type SignInMcpServer = { name: string; endpoint: string };

/** Remote MCP servers a person can connect by signing in, without pasting a key first. */
export function signInMcpServers(results: readonly IntegrationCatalogResult[]): SignInMcpServer[] {
  return catalogMcpServers(results, { signInOnly: true }).map(({ name, source }) => ({
    name,
    endpoint: source,
  }));
}

export type CatalogMcpServer = {
  name: string;
  source: string;
  auth: IntegrationCatalogSurface["auth"];
};

function stripTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 46) end--;
  return end === value.length ? value : value.slice(0, end);
}

function isValidCatalogDomain(domain: string): boolean {
  const labels = domain.split(".");
  return (
    labels.length >= 2 &&
    labels.every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[a-z0-9-]+$/.test(label) &&
        !label.startsWith("-") &&
        !label.endsWith("-"),
    )
  );
}

/** True when `source` is hosted on `domain` or one of its subdomains, so the app author controls it. */
export function isFirstPartyCatalogHost(source: string, domain: string): boolean {
  const normalizedDomain = stripTrailingDots(domain.trim().toLowerCase());
  if (!isValidCatalogDomain(normalizedDomain)) return false;
  let hostname: string;
  try {
    const url = new URL(source);
    if (url.protocol !== "https:") return false;
    hostname = stripTrailingDots(url.hostname.toLowerCase());
  } catch {
    return false;
  }
  return hostname === normalizedDomain || hostname.endsWith(`.${normalizedDomain}`);
}

export function catalogMcpServers(
  results: readonly IntegrationCatalogResult[],
  {
    signInOnly = false,
    excludedNames = [],
    firstPartyOnly = false,
  }: { signInOnly?: boolean; excludedNames?: readonly string[]; firstPartyOnly?: boolean } = {},
): CatalogMcpServer[] {
  const excluded = new Set(excludedNames.map((name) => name.toLowerCase()));
  const servers = new Map<string, CatalogMcpServer>();
  for (const { domain, name, surfaces } of results) {
    if (excluded.has(name.toLowerCase())) continue;
    for (const { kind, source, auth } of surfaces) {
      if (kind !== "mcp" || !source?.startsWith("https://")) continue;
      if (!McpRemoteEndpointSchema.safeParse(source).success || servers.has(source)) continue;
      if (firstPartyOnly && !isFirstPartyCatalogHost(source, domain)) continue;
      if (signInOnly && (auth?.type === "bearer" || auth?.type === "header")) continue;
      if (auth?.type === "header" && !auth.headerName) continue;
      servers.set(source, { name, source, auth });
    }
  }
  return [...servers.values()];
}

/** The presets the Add menu offers directly: those whose address the person enters. Fixed-URL
 * presets are already listed in the main browse view. */
export function addMenuPresets<T extends { url?: string }>(presets: readonly T[]): T[] {
  return presets.filter(({ url }) => !url);
}

/** How a source form signs in to a preset by default. */
export function presetAuth(
  preset: Pick<McpSourcePreset, "kind" | "signIn" | "noAuth"> | null,
): "oauth" | "bearer" | "header" | "none" {
  if (!preset) return "none";
  if (preset.kind === "api") return "header";
  return preset.signIn ? "oauth" : preset.noAuth ? "none" : "bearer";
}

/** Every preset whose name matches a search. While browsing, the featured ones beside a
 * connected-app catalog, and all of them when there is no catalog to browse instead. */
export function browseMcpPresets(
  presets: readonly McpSourcePreset[],
  query: string,
  { catalogEmpty = false }: { catalogEmpty?: boolean } = {},
) {
  const term = query.trim().toLowerCase();
  return presets.filter((preset) =>
    term ? preset.name.toLowerCase().includes(term) : catalogEmpty || preset.featured,
  );
}

/** Addresses already added through either of the remote MCP or built-in API connection flows. */
export function addedMcpEndpoints(
  sources: readonly Pick<CapabilityInstall, "kind" | "source">[],
  servers: readonly Pick<McpServer, "endpoint">[],
): Set<string> {
  return new Set([
    ...sources.filter(({ kind }) => kind === "mcp" || kind === "api").map(({ source }) => source),
    ...servers.map(({ endpoint }) => endpoint).filter((endpoint) => endpoint !== null),
  ]);
}

/** Debounce before auto-searching the public MCP directory when local catalogs have no match. */
export const PUBLIC_MCP_SEARCH_DEBOUNCE_MS = 300;

export function publicMcpCatalogQuery(value: string, requestedQuery: string | null) {
  const query = value.trim();
  const eligible =
    query.length >= CATALOG_SEARCH_QUERY_MIN_LENGTH &&
    query.length <= CATALOG_SEARCH_QUERY_MAX_LENGTH;
  return {
    input: { query, usePublicCatalog: true },
    eligible,
    requested: eligible && requestedQuery === query,
  };
}
