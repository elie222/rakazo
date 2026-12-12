import type { ToolSearchHit } from "@rakazo/adapter-kit";
import type { IntegrationCatalogResult, IntegrationCatalogSurface } from "@rakazo/contracts";
import {
  CATALOG_SEARCH_QUERY_MAX_LENGTH,
  CATALOG_SEARCH_QUERY_MIN_LENGTH,
} from "@rakazo/contracts";
import { catalogMcpServers } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";

type PublicMcpCatalogSearch = (
  query: string,
  signal: AbortSignal,
) => Promise<IntegrationCatalogResult[]>;

const AUTH_DESCRIPTIONS: Record<NonNullable<IntegrationCatalogSurface["auth"]>["type"], string> = {
  oauth: "Public directory remote MCP server (OAuth sign-in).",
  none: "Public directory remote MCP server (no auth required).",
  bearer: "Public directory remote MCP server (requires bearer token).",
  header: "Public directory remote MCP server (requires API header).",
};

/**
 * Fallback search over the public MCP directory for bots. Keeps only servers whose endpoint host
 * belongs to the listing's own domain, uses the validated domain as the server name, and strips
 * untrusted free-text descriptions so directory metadata cannot steer the model.
 */
export async function searchPublicMcpDirectoryHits(
  search: PublicMcpCatalogSearch,
  query: string,
  limit: number,
  signal: AbortSignal,
): Promise<{ hits: ToolSearchHit[]; unavailable?: boolean }> {
  const term = query.trim();
  if (
    term.length < CATALOG_SEARCH_QUERY_MIN_LENGTH ||
    term.length > CATALOG_SEARCH_QUERY_MAX_LENGTH
  ) {
    return { hits: [] };
  }
  const results = await bestEffort("find_tool public MCP directory", search(term, signal));
  if (!results) return { hits: [], unavailable: true };
  // Use the listing's validated domain rather than its free-text display name.
  const domainNamed = results.map((entry) => ({
    ...entry,
    name: entry.domain.trim().toLowerCase(),
  }));
  const servers = catalogMcpServers(domainNamed, { firstPartyOnly: true }).slice(0, limit);
  return {
    hits: servers.map((server) => ({
      id: server.source,
      name: server.name,
      description: server.auth
        ? AUTH_DESCRIPTIONS[server.auth.type]
        : "Public directory remote MCP server.",
      next: "add_mcp_server",
      details: {
        name: server.name,
        transport: "streamable_http",
        ...(server.auth ? { auth: server.auth.type } : {}),
      },
    })),
  };
}
