/**
 * Protocol-level setup hints for OAuth authorization servers that do not offer dynamic client
 * registration (RFC 7591). Matched strictly by discovered issuer origin, never by plugin or
 * vendor name.
 */
export type McpOAuthIssuerHint = {
  name: string;
  helpUrl: string;
  requiresClientSecret: boolean;
  defaultAuthorizationParams?: string;
};

const KNOWN_OAUTH_ISSUERS: Readonly<Record<string, McpOAuthIssuerHint>> = {
  "https://accounts.google.com": {
    name: "Google",
    helpUrl:
      "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true",
    requiresClientSecret: true,
    defaultAuthorizationParams: "access_type=offline&prompt=consent",
  },
};

export function mcpOAuthIssuerHint(
  authorizationServer: string | null | undefined,
): McpOAuthIssuerHint | null {
  const trimmed = authorizationServer?.trim();
  if (!trimmed || !URL.canParse(trimmed)) return null;
  const { origin } = new URL(trimmed);
  return Object.hasOwn(KNOWN_OAUTH_ISSUERS, origin) ? KNOWN_OAUTH_ISSUERS[origin]! : null;
}
