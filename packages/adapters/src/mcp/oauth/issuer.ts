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

export type StdioIssuerValidationOptions = {
  allowLegacyStdioRootSlash?: boolean;
  configuredStdioIssuer?: string;
};

type StdioClientIssuerFields = {
  authorization_server?: string;
  authorization_server_issuer?: string;
};

/** Effective configured issuer for a stdio OAuth client (verbatim when stored, else legacy href). */
export function configuredStdioIssuer(
  client: StdioClientIssuerFields | undefined,
): string | undefined {
  return client?.authorization_server_issuer ?? client?.authorization_server;
}

/**
 * Stdio issuer validation options: strict against `authorization_server_issuer` when stored,
 * or allowing an earlier normalized bare-origin trailing `/` when absent.
 */
export function stdioIssuerOptions(
  client: StdioClientIssuerFields | undefined,
  serverEndpoint: string | null | undefined,
): StdioIssuerValidationOptions {
  if (serverEndpoint !== null) return {};
  const configured = client?.authorization_server_issuer;
  return configured !== undefined
    ? { configuredStdioIssuer: configured }
    : { allowLegacyStdioRootSlash: true };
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
  options?: StdioIssuerValidationOptions,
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

/** Captures RFC 9207 capability from a raw GET discovery response using a single bounded read. */
export async function inspectDiscoveryResponse(
  input: string | URL | Request,
  init: RequestInit | undefined,
  response: Response,
): Promise<{
  response: Response;
  observed?: { issuer: string; issParameterSupported: boolean };
}> {
  if (!response.ok) return { response };
  const request = input instanceof Request ? input : undefined;
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
  if (method !== "GET") return { response };
  const href = request ? request.url : String(input);
  const isDiscovery =
    (URL.canParse(href) && isAuthorizationServerDiscoveryUrl(new URL(href))) ||
    (response.url !== "" &&
      URL.canParse(response.url) &&
      isAuthorizationServerDiscoveryUrl(new URL(response.url)));
  if (!isDiscovery) return { response };
  return await readBoundedDiscoveryResponse(response, init?.signal ?? request?.signal ?? undefined);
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

/** Resolves whether RFC 9207 `iss` is advertised on cached OAuth state. */
export function resolvedIssParameterSupported(
  oauth: { issParameterSupported?: boolean; discoveryState?: OAuthDiscoveryState } | undefined,
): boolean | undefined {
  if (typeof oauth?.issParameterSupported === "boolean") return oauth.issParameterSupported;
  return metadataIssParameterSupported(oauth?.discoveryState?.authorizationServerMetadata);
}

/**
 * Compares a stored `grantIssuer` against the validated discovery issuer.
 * Matches exact strings or bare-origin root-slash equivalents (`https://host` vs `https://host/`)
 * so an earlier bare-origin stdio row without AS metadata survives resaving to a slashless issuer,
 * while keeping path-bearing issuers (`/a` vs `/a/`) and all different origins strictly distinct.
 */
export function sameGrantIssuer(left: string, right: string | undefined): boolean {
  if (right === undefined) return false;
  if (left === right) return true;
  if (!URL.canParse(left) || !URL.canParse(right)) return false;
  const a = new URL(left);
  const b = new URL(right);
  return (
    a.origin === b.origin &&
    a.pathname === "/" &&
    b.pathname === "/" &&
    a.search === "" &&
    b.search === "" &&
    a.hash === "" &&
    b.hash === ""
  );
}

/** Resolves the issuer string previously associated with a cached discovery record. */
export function previousDiscoveryIssuer(
  discovery: OAuthDiscoveryState | undefined,
  serverEndpoint?: string | null,
  options?: StdioIssuerValidationOptions,
): string | undefined {
  if (!discovery?.authorizationServerUrl) return undefined;
  try {
    return validateDiscoveryIssuer(discovery, serverEndpoint, options);
  } catch {
    return discovery.authorizationServerUrl;
  }
}

export type CachedDiscoveryResolution = {
  discovery: OAuthDiscoveryState | undefined;
  discardedMismatch: boolean;
  discardedServerUrl: boolean;
};

/**
 * Validates cached discovery state before the SDK consumes it.
 *
 * Non-interactive paths (`rediscover` unset/false) reject mismatched cached issuers strictly.
 * Interactive reconnect (`rediscover: true`) drops stale/mismatched cached metadata (or the
 * whole discovery record if `authorizationServerUrl` itself fails validation) so `auth()`
 * rediscovers live metadata and `saveDiscoveryState()` validates it strictly.
 */
export function resolveCachedDiscoveryState(input: {
  oauth: { issParameterSupported?: boolean; discoveryState?: OAuthDiscoveryState } | undefined;
  oauthClient: StdioClientIssuerFields | undefined;
  serverEndpoint?: string | null;
  rediscover?: boolean;
}): CachedDiscoveryResolution {
  const discovery = input.oauth?.discoveryState;
  if (!discovery) {
    return { discovery: undefined, discardedMismatch: false, discardedServerUrl: false };
  }
  const issuerOptions = stdioIssuerOptions(input.oauthClient, input.serverEndpoint);
  try {
    validateDiscoveryIssuer(discovery, input.serverEndpoint, issuerOptions);
  } catch (error) {
    if (!input.rediscover || !(error instanceof McpOAuthIssuerMismatchError)) {
      throw error;
    }
    if (discovery.authorizationServerMetadata) {
      const { authorizationServerMetadata: _stale, ...withoutMetadata } = discovery;
      try {
        validateDiscoveryIssuer(withoutMetadata, input.serverEndpoint, issuerOptions);
        return {
          discovery: withoutMetadata,
          discardedMismatch: true,
          discardedServerUrl: false,
        };
      } catch (urlError) {
        if (urlError instanceof McpOAuthIssuerMismatchError) {
          return { discovery: undefined, discardedMismatch: true, discardedServerUrl: true };
        }
        throw urlError;
      }
    }
    return { discovery: undefined, discardedMismatch: true, discardedServerUrl: true };
  }
  // An older cached OIDC record may have had `authorization_response_iss_parameter_supported`
  // stripped by SDK 1.32.2; drop cached AS metadata so `auth()` rediscovers through `wrapFetch`.
  if (
    input.rediscover &&
    discovery.authorizationServerMetadata &&
    resolvedIssParameterSupported(input.oauth) === undefined
  ) {
    const { authorizationServerMetadata: _stale, ...withoutMetadata } = discovery;
    return { discovery: withoutMetadata, discardedMismatch: false, discardedServerUrl: false };
  }
  return { discovery, discardedMismatch: false, discardedServerUrl: false };
}
