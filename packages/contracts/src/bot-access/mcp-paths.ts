export const BOT_MCP_PATH = "/api/mcp";
export const BOT_MCP_CONSENT_PATH = "/mcp/connect";
export const BOT_MCP_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";
export const BOT_MCP_ISSUER_METADATA_PATH = "/.well-known/oauth-authorization-server";

export function mcpClientLabel(redirectUri: string | null | undefined): string | null {
  const redirect = URL.parse(redirectUri ?? "");
  return redirect ? redirect.host || redirect.protocol.slice(0, -1) : null;
}
