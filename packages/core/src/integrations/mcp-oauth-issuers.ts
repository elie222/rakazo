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
};

const KNOWN_OAUTH_ISSUERS = new Map<string, McpOAuthIssuerHint>([
  [
    "https://accounts.google.com",
    {
      name: "Google",
      helpUrl:
        "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true",
      requiresClientSecret: true,
      defaultAuthorizationParams: "access_type=offline&prompt=consent",
    },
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
