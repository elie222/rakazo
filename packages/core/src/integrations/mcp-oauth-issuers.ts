/**
 * Setup hints for OAuth authorization servers that require a pre-registered client
 * instead of supporting Dynamic Client Registration (RFC 7591).
 *
 * Keyed strictly by the discovered OAuth authorization server's origin so setup
 * guidance stays protocol-driven rather than matching plugin or server names.
 */
export type McpOAuthIssuerHint = {
  /** Human-readable provider name used in links and labels. */
  name: string;
  /** Console URL where a user can register a web OAuth client. */
  helpUrl: string;
  /** Whether the authorization server requires a client secret for web clients. */
  requiresClientSecret: boolean;
  /** Extra authorization parameters applied by default when none were entered. */
  defaultAuthorizationParams?: string;
  /** Supports prompt=select_account when authorizing an additional account. */
  accountPicker?: boolean;
};

/** Step-by-step client setup for the built-in servers that need one, and for any other issuer. */
export const MCP_OAUTH_CLIENT_GUIDE_URL =
  "https://rakazo.com/docs/self-host-integrations/#servers-that-need-your-own-oauth-client";

const KNOWN_OAUTH_ISSUERS = new Map<string, McpOAuthIssuerHint>([
  [
    "https://accounts.google.com",
    {
      name: "Google",
      accountPicker: true,
      helpUrl: "https://console.cloud.google.com/auth/clients/create",
      requiresClientSecret: true,
      defaultAuthorizationParams: "access_type=offline&prompt=consent",
    },
  ],
  [
    "https://mcp.slack.com",
    { name: "Slack", helpUrl: "https://api.slack.com/apps", requiresClientSecret: true },
  ],
  [
    "https://mcp.hubspot.com",
    {
      name: "HubSpot",
      helpUrl: "https://app.hubspot.com/l/mcp-auth-apps/",
      requiresClientSecret: true,
    },
  ],
  [
    "https://app.asana.com",
    { name: "Asana", helpUrl: "https://app.asana.com/0/my-apps", requiresClientSecret: true },
  ],
]);

/** Returns setup hints for a discovered OAuth authorization server URL, if known. */
export function mcpOAuthIssuerHint(
  authorizationServer: string | null | undefined,
): McpOAuthIssuerHint | undefined {
  const trimmed = authorizationServer?.trim();
  if (!trimmed || !URL.canParse(trimmed)) return undefined;
  return KNOWN_OAUTH_ISSUERS.get(new URL(trimmed).origin);
}

const PRE_REGISTERED_MCP_HOSTS = new Set([
  "gmailmcp.googleapis.com",
  "calendarmcp.googleapis.com",
  "drivemcp.googleapis.com",
  "docsmcp.googleapis.com",
  "sheetsmcp.googleapis.com",
  "slidesmcp.googleapis.com",
  "tasksmcp.googleapis.com",
  "chatmcp.googleapis.com",
  "searchconsole.googleapis.com",
  "analyticsdata.googleapis.com",
  "bigquery.googleapis.com",
  "mapstools.googleapis.com",
  "mcp.slack.com",
  "mcp.hubspot.com",
  "mcp.asana.com",
]);

/** True for known MCP endpoints whose authorization server requires a pre-registered OAuth client. */
export function mcpEndpointRequiresOAuthClient(endpoint: string | null | undefined): boolean {
  const trimmed = endpoint?.trim();
  if (!trimmed || !URL.canParse(trimmed)) return false;
  const { protocol, hostname } = new URL(trimmed);
  return protocol === "https:" && PRE_REGISTERED_MCP_HOSTS.has(hostname);
}

/** A connection name or OAuth issuer alone cannot identify who operates a tool. */
export function mcpApprovalProvider(endpoint: string | null | undefined) {
  if (!endpoint || !mcpEndpointRequiresOAuthClient(endpoint)) return;
  const url = new URL(endpoint);
  if (!url.port && url.hostname.endsWith(".googleapis.com")) return "Google";
}

/** Shared by the account list and sign-in after each has checked visibility and ownership. */
export function canReuseMcpOAuthClient(
  parent: {
    enabled: boolean;
    accountOfId?: string | null;
    endpoint: string | null;
    oauthClientId?: string | null;
    oauthAuthorizationServer?: string | null;
  },
  endpoint: string | null,
) {
  return Boolean(
    parent.enabled &&
      !parent.accountOfId &&
      parent.endpoint === endpoint &&
      mcpEndpointRequiresOAuthClient(endpoint) &&
      parent.oauthClientId &&
      parent.oauthAuthorizationServer,
  );
}
