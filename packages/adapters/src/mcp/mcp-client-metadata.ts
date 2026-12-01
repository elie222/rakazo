import {
  ipVersion,
  isCloudMetadataHost,
  isInternalHostname,
  isNonPublicAddress,
  normalizeHost,
} from "@rakazo/contracts";

/** Public path for the web and mobile MCP OAuth Client ID Metadata Document (CIMD). */
export const MCP_CLIENT_METADATA_PATH = "/api/mcp/client-metadata.json";

/** Public path for the desktop loopback MCP OAuth Client ID Metadata Document (CIMD). */
export const MCP_DESKTOP_CLIENT_METADATA_PATH = "/api/mcp/desktop-client-metadata.json";

/** Registered web callback path for MCP OAuth sign-in. */
export const MCP_OAUTH_CALLBACK_PATH = "/mcp/oauth/callback";

/**
 * Where a sign-in is sent back when the authorization server registers only loopback
 * redirects. Nothing listens there: the desktop app reads the code from the navigation
 * itself, and RFC 8252 has servers accept any port on a loopback redirect.
 */
export const MCP_LOOPBACK_REDIRECT_URI = "http://127.0.0.1:53682/callback";

export type McpClientMetadataDocument = {
  client_id: string;
  client_name: string;
  client_uri: string;
  redirect_uris: readonly [string];
  grant_types: readonly ["authorization_code", "refresh_token"];
  response_types: readonly ["code"];
  token_endpoint_auth_method: "none";
};

export type McpClientMetadataDocuments = {
  web: McpClientMetadataDocument;
  desktop: McpClientMetadataDocument;
};

const NON_PUBLIC_HOST_DOMAINS = [
  "ts.net",
  "home.arpa",
  "localdomain",
  "lan",
  "home",
  "corp",
  "onion",
  "in-addr.arpa",
  "ip6.arpa",
] as const;

function isPrivateOnlyDomain(host: string): boolean {
  return NON_PUBLIC_HOST_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/**
 * Canonical HTTPS origin when `value` is reachable by external authorization servers,
 * or `undefined` for plain HTTP, localhost, loopback, private-network, internal, or
 * non-root URLs.
 */
export function publicHttpsOrigin(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return undefined;
  if (url.hostname.endsWith(".")) return undefined;
  const host = normalizeHost(url.hostname);
  if (!host || isInternalHostname(host) || isCloudMetadataHost(host) || isPrivateOnlyDomain(host))
    return undefined;
  if (ipVersion(host) !== 0) return isNonPublicAddress(host) ? undefined : url.origin;
  if (!host.includes(".")) return undefined;
  return url.origin;
}

/**
 * Builds the static public CIMD documents for a deployment when `webOrigin` is a public
 * HTTPS origin. Web and desktop loopback redirect URIs stay in separate documents so
 * servers that enforce per-client redirect policies never see mixed redirect classes.
 */
export function mcpClientMetadataDocuments(
  webOrigin: string | undefined,
): McpClientMetadataDocuments | undefined {
  const origin = publicHttpsOrigin(webOrigin);
  if (!origin) return undefined;
  return {
    web: {
      client_id: `${origin}${MCP_CLIENT_METADATA_PATH}`,
      client_name: "Rakazo",
      client_uri: origin,
      redirect_uris: [`${origin}${MCP_OAUTH_CALLBACK_PATH}`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    desktop: {
      client_id: `${origin}${MCP_DESKTOP_CLIENT_METADATA_PATH}`,
      client_name: "Rakazo Desktop",
      client_uri: origin,
      redirect_uris: [MCP_LOOPBACK_REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
  };
}

/**
 * Selects the published CIMD `client_id` URL whose `redirect_uris` contains `redirectUri`,
 * provided the authorization server does not explicitly exclude `token_endpoint_auth_method: "none"`.
 */
export function mcpClientMetadataUrlForRedirect(
  documents: McpClientMetadataDocuments | undefined,
  redirectUri: string | undefined,
  supportedAuthMethods?: readonly string[],
): string | undefined {
  if (!documents || !redirectUri) return undefined;
  if (Array.isArray(supportedAuthMethods) && !supportedAuthMethods.includes("none")) {
    return undefined;
  }
  if (documents.web.redirect_uris.includes(redirectUri)) return documents.web.client_id;
  if (documents.desktop.redirect_uris.includes(redirectUri)) return documents.desktop.client_id;
  return undefined;
}

/**
 * Whether a stored `client_id` is one of Rakazo's published CIMD document URLs whose
 * `redirect_uris` does not match `redirectUri` (or belongs to an earlier `WEB_ORIGIN`).
 */
export function isIncompatiblePublishedCimdClient(
  documents: McpClientMetadataDocuments | undefined,
  clientId: string | undefined,
  redirectUri: string | undefined,
): boolean {
  if (!clientId || !redirectUri) return false;
  if (documents) {
    if (clientId === documents.web.client_id) {
      return !documents.web.redirect_uris.includes(redirectUri);
    }
    if (clientId === documents.desktop.client_id) {
      return !documents.desktop.redirect_uris.includes(redirectUri);
    }
  }
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.search !== "" || url.hash !== "") return false;
  if (url.pathname === MCP_CLIENT_METADATA_PATH) {
    return (
      redirectUri !== `${url.origin}${MCP_OAUTH_CALLBACK_PATH}` ||
      (documents !== undefined && clientId !== documents.web.client_id)
    );
  }
  if (url.pathname === MCP_DESKTOP_CLIENT_METADATA_PATH) {
    return (
      redirectUri !== MCP_LOOPBACK_REDIRECT_URI ||
      (documents !== undefined && clientId !== documents.desktop.client_id)
    );
  }
  return false;
}
