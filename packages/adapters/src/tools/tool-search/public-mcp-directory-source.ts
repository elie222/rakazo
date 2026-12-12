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
  oauth: "Official remote MCP server (OAuth sign-in).",
  none: "Official remote MCP server (no auth required).",
  bearer: "Official remote MCP server (requires bearer token).",
  header: "Official remote MCP server (requires API header).",
};

/**
 * Fallback search over the public MCP directory for bots. Keeps only first-party servers whose
 * endpoint host belongs to the app's own domain, and strips untrusted free-text descriptions.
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
  const servers = catalogMcpServers(results, { firstPartyOnly: true }).slice(0, limit);
  return {
    hits: servers.map((server) => ({
      id: server.source,
      name: server.name,
      description: server.auth
        ? AUTH_DESCRIPTIONS[server.auth.type]
        : "Official remote MCP server.",
      next: "add_mcp_server",
      details: {
        name: server.name,
        transport: "streamable_http",
        ...(server.auth ? { auth: server.auth.type } : {}),
      },
    })),
  };
}
