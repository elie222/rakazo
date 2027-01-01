import { tryParseUrl } from "@rakazo/contracts";
import { MCP_SOURCE_PRESETS } from "./mcp-source-presets.js";

/**
 * Setup hints for OAuth authorization servers that require a pre-registered client
 * instead of supporting Dynamic Client Registration (RFC 7591).
 *
 * Keyed by the discovered issuer URL or its origin so setup
 * guidance stays protocol-driven rather than matching plugin or server names.
 */
export type McpOAuthIssuerHint = {
  /** Human-readable provider name used in links and labels. */
  name: string;
  /** Console URL where a user can register a web OAuth client. */
  helpUrl: string;
  /** Console URL for a one-step personal-use client (single account), when offered. */
  personalHelpUrl?: string;
  /** Whether the authorization server requires a client secret for web clients. */
  requiresClientSecret: boolean;
  /** Registration is advertised but restricted to approved clients. */
  restrictedRegistration?: boolean;
  /** Extra authorization parameters applied by default when none were entered. */
  defaultAuthorizationParams?: string;
  /** Supports prompt=select_account when authorizing an additional account. */
  accountPicker?: boolean;
};

/** Step-by-step client setup for the built-in servers that need one, and for any other issuer. */
export const MCP_OAUTH_CLIENT_GUIDE_URL =
  "https://rakazo.com/docs/self-host-integrations/#servers-that-need-your-own-oauth-client";

const META_ADS_ISSUER = "https://www.facebook.com/ads";
const X_ISSUER = "https://api.x.com";

const KNOWN_OAUTH_ISSUERS = new Map<string, McpOAuthIssuerHint>([
  [
    X_ISSUER,
    {
      name: "X",
      helpUrl: "https://developer.x.com",
      requiresClientSecret: false,
    },
  ],
  [
    META_ADS_ISSUER,
    {
      name: "Meta Ads",
      helpUrl:
        "https://developers.facebook.com/documentation/ads-commerce/ads-ai-connectors/ads-mcp-server/ads-mcp-server-get-started",
      requiresClientSecret: false,
      restrictedRegistration: true,
    },
  ],
  [
    "https://accounts.google.com",
    {
      name: "Google",
      accountPicker: true,
      personalHelpUrl:
        "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true",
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
  const url = trimmed ? tryParseUrl(trimmed) : undefined;
  if (!url) return undefined;
  return KNOWN_OAUTH_ISSUERS.get(url.href) ?? KNOWN_OAUTH_ISSUERS.get(url.origin);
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

/** Setup guidance before discovery. Never use a preset to choose where credentials go. */
export function mcpPresetClientRequirement(endpoint: string | null | undefined) {
  const trimmed = endpoint?.trim();
  const url = trimmed ? tryParseUrl(trimmed) : undefined;
  if (!url) return;
  if (url.protocol !== "https:") return;
  if (url.href === "https://mcp.facebook.com/ads") return mcpOAuthIssuerHint(META_ADS_ISSUER);
  if (url.hostname === "api.x.com") return mcpOAuthIssuerHint(X_ISSUER);
  if (PRE_REGISTERED_MCP_HOSTS.has(url.hostname)) return { requiresClientSecret: true };
}

export function mcpEndpointRequiresOAuthClient(endpoint: string | null | undefined): boolean {
  return Boolean(mcpPresetClientRequirement(endpoint));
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

// Only exact built-in endpoints can share a personal registration. Discovery must
// still match the saved issuer before the provider can use the client.
export const GOOGLE_MCP_ENDPOINTS = MCP_SOURCE_PRESETS.flatMap(({ url }) =>
  url && mcpApprovalProvider(url) === "Google" ? [url] : [],
);

export function sharedGoogleClientSource<
  T extends {
    endpoint: string | null;
    oauthClientId?: string | null;
    oauthAuthorizationServer?: string | null;
  },
>(endpoint: string | null, candidates: T[]): T | undefined {
  if (!endpoint || !GOOGLE_MCP_ENDPOINTS.includes(endpoint)) return;
  const matches = candidates.filter(
    (candidate) =>
      candidate.endpoint &&
      candidate.endpoint !== endpoint &&
      GOOGLE_MCP_ENDPOINTS.includes(candidate.endpoint) &&
      candidate.oauthClientId &&
      candidate.oauthAuthorizationServer === "https://accounts.google.com/",
  );
  // Separate projects may be intentional. Never guess between them.
  if (new Set(matches.map((candidate) => candidate.oauthClientId)).size === 1) return matches[0];
}
