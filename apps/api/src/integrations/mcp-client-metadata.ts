import {
  MCP_CLIENT_METADATA_PATH,
  MCP_DESKTOP_CLIENT_METADATA_PATH,
  mcpClientMetadataDocuments,
} from "@rakazo/adapters";
import type { Hono } from "hono";

const CACHE_CONTROL = "public, max-age=3600";

/**
 * Publishes Rakazo's OAuth Client ID Metadata Documents (CIMD) for remote MCP servers.
 * Served only when `webOrigin` is a public HTTPS origin so external authorization servers
 * can fetch them; local, loopback, private-IP, and plain-HTTP deployments return 404.
 */
export function mountMcpClientMetadata(app: Hono, webOrigin: string): void {
  const documents = mcpClientMetadataDocuments(webOrigin);
  app.get(MCP_CLIENT_METADATA_PATH, (c) =>
    documents ? c.json(documents.web, 200, { "cache-control": CACHE_CONTROL }) : c.notFound(),
  );
  app.get(MCP_DESKTOP_CLIENT_METADATA_PATH, (c) =>
    documents ? c.json(documents.desktop, 200, { "cache-control": CACHE_CONTROL }) : c.notFound(),
  );
}
