import { BOT_MCP_CONSENT_PATH, BOT_MCP_PATH } from "@autobots/contracts/mcp-paths";

export const MCP_SCOPE = "mcp:use";

function secureOrigin(url: URL) {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  );
}

export function mcpOAuthConfig(webOrigin: string, authOrigin: string) {
  const resource = new URL(BOT_MCP_PATH, webOrigin);
  const issuer = new URL(authOrigin);
  if (!secureOrigin(resource) || !secureOrigin(issuer)) return undefined;
  return {
    resource: resource.href,
    issuer: issuer.origin,
    consentPage: new URL(BOT_MCP_CONSENT_PATH, webOrigin).href,
  };
}

export type McpOAuthConfig = NonNullable<ReturnType<typeof mcpOAuthConfig>>;
