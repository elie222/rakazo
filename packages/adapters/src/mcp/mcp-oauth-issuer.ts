import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { ClientError, readResponseWithin } from "@rakazo/core";

export const DISCOVERY_METADATA_MAX_BYTES = 512 * 1024;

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
 * Advertised PRM issuers (`resourceMetadata.authorization_servers`) and configured stdio
 * issuers keep their exact string. SDK v1's legacy origin fallback synthesizes
 * `String(new URL("/", serverUrl))` with a trailing slash; its canonical issuer identifier
 * is `new URL(serverUrl).origin`.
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
  return url;
}

/** Validates RFC 8414 §3.3 `metadata.issuer` against the expected discovery issuer. */
export function validateDiscoveryIssuer(
  discovery: OAuthDiscoveryState | undefined,
  serverEndpoint?: string | null,
  options?: { allowLegacyStdioRootSlash?: boolean; configuredStdioIssuer?: string },
): string | undefined {
  if (!discovery?.authorizationServerUrl) return undefined;
  let expectedIssuer = expectedDiscoveryIssuer(discovery, serverEndpoint);
  if (serverEndpoint === null && options?.configuredStdioIssuer !== undefined) {
    const configured = options.configuredStdioIssuer;
    // An earlier worker/API release records `new URL(configured).href` (appending `/`) in
    // `discoveryState.authorizationServerUrl` for bare-origin stdio issuers; accept that
    // discovery URL while still comparing `metadata.issuer` strictly against `configured`.
    const isNormalizedOriginRoot =
      URL.canParse(configured) &&
      configured === new URL(configured).origin &&
      expectedIssuer === `${configured}/`;
    if (expectedIssuer !== configured && !isNormalizedOriginRoot) {
      throw new McpOAuthIssuerMismatchError();
    }
    expectedIssuer = configured;
  }
  const metadata = discovery.authorizationServerMetadata;
  if (metadata) {
    if (typeof metadata.issuer !== "string") {
      throw new McpOAuthIssuerMismatchError();
    }
    if (metadata.issuer !== expectedIssuer) {
      // Earlier stdio rows normalized bare-origin issuers with `new URL(...).href`,
      // storing `https://host/` beside cached metadata whose issuer is `https://host`.
      if (
        options?.allowLegacyStdioRootSlash &&
        serverEndpoint === null &&
        URL.canParse(expectedIssuer)
      ) {
        const origin = new URL(expectedIssuer).origin;
        if (expectedIssuer === `${origin}/` && metadata.issuer === origin) {
          return origin;
        }
      }
      throw new McpOAuthIssuerMismatchError();
    }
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
 * Performs one bounded read of a raw discovery response so both RFC 9207 capability
 * extraction and the SDK's subsequent parse read the same bounded body. Oversized metadata
 * throws `ResponseTooLargeError` before the SDK can parse and strip OIDC fields.
 */
export async function readBoundedDiscoveryResponse(
  response: Response,
  signal?: AbortSignal,
): Promise<{
  response: Response;
  observed?: { issuer: string; issParameterSupported: boolean };
}> {
  const raw = await readResponseWithin(response, {
    maxBytes: DISCOVERY_METADATA_MAX_BYTES,
    tooLargeMessage: "MCP authorization server metadata exceeds the maximum allowed size",
    signal,
  });
  const bytes = new Uint8Array(raw.byteLength);
  bytes.set(raw);
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.set("content-length", String(bytes.byteLength));
  const isNullBodyStatus =
    response.status === 204 || response.status === 205 || response.status === 304;
  const boundedResponse = new Response(isNullBodyStatus ? null : bytes, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { response: boundedResponse };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { response: boundedResponse };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.issuer !== "string") return { response: boundedResponse };
  return {
    response: boundedResponse,
    observed: {
      issuer: record.issuer,
      issParameterSupported: record.authorization_response_iss_parameter_supported === true,
    },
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
