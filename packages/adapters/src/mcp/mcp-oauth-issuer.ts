import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { ClientError, readBoundedResponseBytes } from "@rakazo/core";

const DISCOVERY_METADATA_MAX_BYTES = 512 * 1024;

/** RFC 8414 §3.3 metadata issuer mismatch or RFC 9207 callback `iss` mismatch or omission. */
export class McpOAuthIssuerMismatchError extends ClientError {
  constructor(
    message = "MCP authorization server metadata issuer does not match the discovered authorization server",
    options?: ErrorOptions,
  ) {
    super("BAD_REQUEST", message, "BAD_REQUEST", options);
    this.name = "McpOAuthIssuerMismatchError";
  }
}

/**
 * Expected RFC 8414 §3.3 issuer identifier for a discovery state.
 *
 * Advertised PRM issuers (`resourceMetadata.authorization_servers`) keep their exact string.
 * SDK v1's legacy origin fallback synthesizes `String(new URL("/", serverUrl))` with a
 * trailing slash; its canonical issuer identifier is `new URL(serverUrl).origin`.
 * Stdio servers store `oauthClient.authorization_server` normalized via `new URL(...).href`,
 * which likewise adds a trailing slash to a pathless origin.
 */
export function expectedDiscoveryIssuer(
  discovery: OAuthDiscoveryState,
  serverEndpoint?: string | null,
): string {
  const url = discovery.authorizationServerUrl;
  const advertised = discovery.resourceMetadata?.authorization_servers;
  if (advertised && advertised.length > 0) {
    if (!advertised.includes(url)) {
      throw new McpOAuthIssuerMismatchError(
        "MCP authorization server does not match the protected resource metadata",
      );
    }
    return url;
  }
  if (serverEndpoint && URL.canParse(serverEndpoint)) {
    const serverOrigin = new URL(serverEndpoint).origin;
    if (url === `${serverOrigin}/`) return serverOrigin;
    return url;
  }
  if (serverEndpoint === null && URL.canParse(url)) {
    const parsed = new URL(url);
    if (url === `${parsed.origin}/`) return parsed.origin;
  }
  return url;
}

/** Validates RFC 8414 §3.3 `metadata.issuer` against the expected discovery issuer. */
export function validateDiscoveryIssuer(
  discovery: OAuthDiscoveryState | undefined,
  serverEndpoint?: string | null,
): string | undefined {
  if (!discovery?.authorizationServerUrl) return undefined;
  const expectedIssuer = expectedDiscoveryIssuer(discovery, serverEndpoint);
  const metadata = discovery.authorizationServerMetadata;
  if (metadata && (typeof metadata.issuer !== "string" || metadata.issuer !== expectedIssuer)) {
    throw new McpOAuthIssuerMismatchError();
  }
  return expectedIssuer;
}

/** Whether a URL is an RFC 8414 or OpenID Connect authorization server discovery endpoint. */
export function isAuthorizationServerDiscoveryUrl(url: URL): boolean {
  const pathname = url.pathname;
  return (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname.startsWith("/.well-known/oauth-authorization-server/") ||
    pathname === "/.well-known/openid-configuration" ||
    pathname.startsWith("/.well-known/openid-configuration/") ||
    pathname.endsWith("/.well-known/openid-configuration")
  );
}

/**
 * Reads `issuer` and RFC 9207 `authorization_response_iss_parameter_supported` from a raw
 * discovery response without consuming the body the SDK parses next. SDK 1.32.2's OIDC
 * schema strips this field before `saveDiscoveryState()` receives the metadata.
 */
export async function readDiscoveryMetadataIssSupport(
  response: Response,
): Promise<{ issuer: string; issParameterSupported: boolean } | undefined> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > DISCOVERY_METADATA_MAX_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    const bytes = await readBoundedResponseBytes(response.clone(), {
      maxBytes: DISCOVERY_METADATA_MAX_BYTES,
      tooLargeMessage: "OAuth discovery metadata is too large",
      read: (operation) => operation(),
    });
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.issuer !== "string") return undefined;
  return {
    issuer: record.issuer,
    issParameterSupported: record.authorization_response_iss_parameter_supported === true,
  };
}

/** Reads `authorization_response_iss_parameter_supported` when preserved on parsed metadata. */
export function metadataIssParameterSupported(
  metadata: OAuthDiscoveryState["authorizationServerMetadata"],
): boolean | undefined {
  if (!metadata) return undefined;
  const value = (metadata as Record<string, unknown>)
    .authorization_response_iss_parameter_supported;
  return typeof value === "boolean" ? value : undefined;
}
