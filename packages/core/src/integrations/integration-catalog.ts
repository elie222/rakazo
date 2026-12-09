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
import { MCP_SOURCE_PRESETS } from "./mcp-source-presets.js";

/** The presets a deployment at `webOrigin` can connect, given the integration providers it has
 * configured. */
export function mcpSourcePresetsFor(
  webOrigin: string,
  configuredProviders: readonly string[] = [],
): McpSourcePreset[] {
  const { origin, hostname } = new URL(webOrigin);
  return MCP_SOURCE_PRESETS.flatMap(({ signInOrigins, replacedBy, ...preset }) =>
    (!signInOrigins || signInOrigins.includes(origin) || isLoopbackHost(hostname)) &&
    !(replacedBy && configuredProviders.includes(replacedBy))
      ? [preset]
      : [],
  );
}

const catalogKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Presets for services the connected-app catalog does not already offer. */
export function presetsOutsideCatalog<T extends Pick<McpSourcePreset, "id" | "name">>(
  presets: readonly T[],
  catalog: readonly { slug: string; name: string }[],
): T[] {
  const offered = new Set(
    catalog.flatMap(({ slug, name }) => [catalogKey(slug), catalogKey(name)]),
  );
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

export function catalogMcpServers(
  results: readonly IntegrationCatalogResult[],
  {
    signInOnly = false,
    excludedNames = [],
  }: { signInOnly?: boolean; excludedNames?: readonly string[] } = {},
): CatalogMcpServer[] {
  const excluded = new Set(excludedNames.map((name) => name.toLowerCase()));
  const servers = new Map<string, CatalogMcpServer>();
  for (const { name, surfaces } of results) {
    if (excluded.has(name.toLowerCase())) continue;
    for (const { kind, source, auth } of surfaces) {
      if (kind !== "mcp" || !source?.startsWith("https://")) continue;
      if (!McpRemoteEndpointSchema.safeParse(source).success || servers.has(source)) continue;
      if (signInOnly && (auth?.type === "bearer" || auth?.type === "header")) continue;
      if (auth?.type === "header" && !auth.headerName) continue;
      servers.set(source, { name, source, auth });
    }
  }
  return [...servers.values()];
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

/** Addresses already added through either of the remote MCP connection flows. */
export function addedMcpEndpoints(
  sources: readonly Pick<CapabilityInstall, "kind" | "source">[],
  servers: readonly Pick<McpServer, "endpoint">[],
): Set<string> {
  return new Set([
    ...sources.filter(({ kind }) => kind === "mcp").map(({ source }) => source),
    ...servers.map(({ endpoint }) => endpoint).filter((endpoint) => endpoint !== null),
  ]);
}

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
