import {
  auth,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { isLocalhostOrLoopbackIp, MCP_OAUTH_RESOURCE_REFUSED } from "@rakazo/contracts";
import { mcpOAuthIssuerHint } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import { combineSignals, sanitizeConnectorError } from "../../integrations/connector-safety.js";
import { isUnreachableHost } from "../../integrations/connector-source.js";
import { closeMcpResource } from "../mcp-close.js";
import type { FailedOAuthRequest } from "../mcp-server-health.js";
import { mcpRequestSignal, secureFetch, withEndpointOriginFallback } from "../mcp-transport.js";
import type { RemoteTransportDependencies } from "../remote-mcp.js";
import type { McpOAuthDefaultClientSource } from "./mcp-oauth-default-clients.js";
import { defaultClientApplies, defaultListsServer } from "./mcp-oauth-default-clients.js";
import {
  McpOAuthRefusedError,
  McpOAuthStoreError,
  McpOAuthUnavailableError,
} from "./mcp-oauth-errors.js";
import type { OAuthMaterial } from "./mcp-oauth-material.js";
import type { StoredMcpOAuthProvider } from "./mcp-oauth-provider.js";
import { REGISTRATION_AUTH_METHODS } from "./mcp-oauth-provider.js";
import type { OAuthRejection } from "./mcp-oauth-rejection.js";
import { formatOAuthRejection, readOAuthRejection } from "./mcp-oauth-rejection.js";
import { mcpBearerHeader, oauthMaterialSecrets } from "./mcp-oauth-secrets.js";

const OAUTH_INSPECT_TIMEOUT_MS = 5_000;

/** Parse, schema or non-MCP transport errors thrown by the MCP SDK when reading an upstream 2xx response. */
function isUpstreamResponseParseError(error: unknown): boolean {
  if (
    error instanceof SyntaxError ||
    error instanceof StreamableHTTPError ||
    error instanceof SseError
  )
    return true;
  return (
    error instanceof Error &&
    error.name === "ZodError" &&
    Array.isArray((error as { issues?: unknown }).issues)
  );
}

/** OAuth traffic runs through the same URL policy as runtime MCP requests
 * (HTTPS enforced, redirects rejected), with the endpoint-origin fallback
 * layered on top for providers like Brex. */
export function oauthFetch(
  endpoint: string,
  network: RemoteTransportDependencies,
  material: OAuthMaterial = {},
  allowPrivateEndpoint = false,
  redact: readonly string[] = [],
  /**
   * Never retry a failed read at the MCP server's origin. A default client is keyed by the
   * authorization server, so its metadata must come from that server rather than from the MCP
   * server, which could name any token endpoint and receive the shared secret.
   */
  restrictToEndpointOrigin = false,
): {
  fetch: typeof fetch;
  close: () => Promise<void>;
  headers: Record<string, string>;
  publicError: (error: unknown, message: string) => Error;
  /** The last answer received was a refusal of the redirect address (RFC 7591). */
  refusedRedirect: () => boolean;
  /** The last request, when its answer was a failure. */
  failedRequest: () => FailedOAuthRequest | undefined;
} {
  const url = new URL(endpoint);
  const localHttp = url.protocol === "http:" && isLocalhostOrLoopbackIp(url.hostname);
  const headers = {
    ...material.headers,
    ...(material.secret
      ? {
          Authorization: mcpBearerHeader(material.secret),
        }
      : {}),
  };
  const safeFetch = secureFetch(
    url,
    {
      allowHttpLocalhost: localHttp,
      allowLocalHttpCredentials: localHttp,
      allowPrivateEndpoint,
    },
    { headers },
    network,
  );
  const fallbackFetch = restrictToEndpointOrigin
    ? safeFetch
    : withEndpointOriginFallback(url.origin, safeFetch);
  // Errors raised by this network layer (URL policy, redirects, unreachable
  // hosts) carry only our own text. Anything else was built by the SDK from an
  // upstream response and may quote its body, so the caller gets `message`.
  // A structured OAuth error is the protocol's own failure: keep its status,
  // error code, and description instead of hiding them behind `message`.
  const networkErrors = new WeakSet<Error>();
  let rejection: OAuthRejection | undefined;
  let lastAnswerStatus: "none" | "ok" | "failed" = "none";
  // The most recent answer's own rejection, so an earlier one cannot explain a later failure.
  let lastRejection: OAuthRejection | undefined;
  let lastFailedRequest: FailedOAuthRequest | undefined;
  let resourceRefused = false;
  const lifetime = new AbortController();
  const recordingFetch: typeof fetch = async (input, init) => {
    lastFailedRequest = undefined;
    resourceRefused = false;
    try {
      const response = await fallbackFetch(input, {
        ...init,
        signal: mcpRequestSignal(input, init, lifetime.signal),
      });
      lastAnswerStatus = response.ok ? "ok" : "failed";
      lastRejection = undefined;
      if (!response.ok) {
        const request = input instanceof Request ? input : undefined;
        lastFailedRequest = {
          href: request ? request.url : new URL(String(input)).href,
          method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
          status: response.status,
        };
        const next = await readOAuthRejection(response);
        if (next) {
          rejection = next;
          lastFailedRequest.registrationUnavailable =
            next.code === "invalid_client_metadata" &&
            /^dynamic (?:client )?registration is not available for this client\.?$/i.test(
              next.description.trim(),
            );
        }
        lastRejection = next;
        resourceRefused =
          next?.code === "invalid_target" &&
          init?.body instanceof URLSearchParams &&
          init.body.has("resource");
      }
      return response;
    } catch (error) {
      lastRejection = undefined;
      if (error instanceof Error) networkErrors.add(error);
      throw error;
    }
  };
  return {
    headers,
    fetch: recordingFetch,
    close: () => {
      // Cancel unread bodies before closing the dispatcher. Loopback uses Node's own pool.
      lifetime.abort();
      return closeMcpResource(async () => {
        await bestEffort("close MCP OAuth network", safeFetch.close());
      });
    },
    refusedRedirect: () => lastRejection?.code === "invalid_redirect_uri",
    failedRequest: () => lastFailedRequest,
    publicError: (error, message) => {
      if (error instanceof McpOAuthStoreError) return error;
      const secrets = [...oauthMaterialSecrets(material), ...redact];
      if (error instanceof Error && networkErrors.has(error)) {
        const reason = sanitizeConnectorError(error, secrets);
        return isUnreachableHost(error)
          ? new McpOAuthUnavailableError(reason, { cause: error })
          : new McpOAuthRefusedError(reason, { cause: error });
      }
      const sdk = sanitizeConnectorError(error, secrets);
      const surfaced = rejection ? formatOAuthRejection(rejection, sdk, secrets) : undefined;
      getLogger().warn(`${message}: ${surfaced ?? sdk}`);
      // Only a server's own answer (including an unparseable or schema-invalid 2xx body), or a
      // sign-in link we refused, is a refusal; anything else after a successful answer is ours.
      if (
        lastAnswerStatus !== "failed" &&
        !(lastAnswerStatus === "ok" && isUpstreamResponseParseError(error)) &&
        !(error instanceof OAuthError) &&
        !(error instanceof McpOAuthRefusedError)
      )
        return new Error(`${message}: ${sdk}`);
      return new McpOAuthRefusedError(
        surfaced ? `${message}: ${surfaced}` : message,
        { cause: error },
        resourceRefused ? MCP_OAUTH_RESOURCE_REFUSED : undefined,
      );
    },
  };
}

/**
 * Some servers (Google's MCP servers, for one) answer the handshake without a
 * token and only challenge tool calls, so connecting never asks for
 * authorization. When the user asks to connect and the server publishes where to
 * authorize (RFC 9728), start that authorization. Without that metadata the SDK
 * would guess the server's own origin and could try to register a client there.
 */
async function startAdvertisedAuthorization(
  provider: StoredMcpOAuthProvider,
  serverUrl: URL,
  fetchFn: typeof fetch,
): Promise<void> {
  let resourceMetadata: Awaited<ReturnType<typeof discoverOAuthProtectedResourceMetadata>>;
  try {
    resourceMetadata = await discoverOAuthProtectedResourceMetadata(serverUrl, undefined, fetchFn);
  } catch {
    return;
  }
  const advertised = resourceMetadata.authorization_servers?.[0];
  if (!advertised) return;
  // Hand the SDK the discovery just verified. Left to rediscover, a failed second
  // read would fall back to the MCP server's own origin and bind the client there.
  await provider.saveDiscoveryState({ authorizationServerUrl: advertised, resourceMetadata });
  await auth(provider, withScope({ serverUrl, fetchFn }, provider));
}

function withScope<T extends object>(options: T, provider: StoredMcpOAuthProvider): T {
  return provider.configuredScope ? { ...options, scope: provider.configuredScope } : options;
}

/**
 * A stdio server has no MCP endpoint to challenge or advertise anything, so
 * authorization starts at the issuer the client was registered with. The SDK
 * gets that issuer as both the cached discovery and the server URL; with no
 * resource metadata, no `resource` parameter is requested.
 */
export async function authorizeAtIssuer(
  provider: StoredMcpOAuthProvider,
  authorizationServer: string,
  fetchFn: typeof fetch,
  authorizationCode?: string,
): Promise<void> {
  if (authorizationCode === undefined)
    await provider.saveDiscoveryState({ authorizationServerUrl: authorizationServer });
  await auth(
    provider,
    withScope(
      {
        serverUrl: new URL(authorizationServer),
        fetchFn,
        ...(authorizationCode === undefined ? {} : { authorizationCode }),
      },
      provider,
    ),
  );
}

/** The MCP endpoint probe of a remote server: connect, and if it does not ask for
 * authorization, start the one it advertises. */
export async function startRemoteAuthorization(
  provider: StoredMcpOAuthProvider,
  endpoint: URL,
  network: ReturnType<typeof oauthFetch>,
  authorizationStarted: () => boolean,
): Promise<void> {
  const probe = new AbortController();
  const baseFetch = provider.wrapFetch(network.fetch);
  const probeFetch: typeof fetch = (input, init) => {
    if (probe.signal.aborted) return Promise.reject(probe.signal.reason);
    return baseFetch(input, {
      ...init,
      signal: mcpRequestSignal(input, init, probe.signal),
    });
  };
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: network.headers },
    authProvider: provider,
    fetch: probeFetch,
  });
  const client = new Client({ name: "rakazo-oauth", version: "0.1.0" });
  const signal = AbortSignal.timeout(15_000);
  try {
    await client.connect(transport, { signal, timeout: 15_000 });
  } finally {
    probe.abort();
    await closeMcpResource(() => client.close());
  }
  if (!authorizationStarted() && !(await provider.tokens()))
    await startAdvertisedAuthorization(provider, endpoint, baseFetch);
}

/** What a token request sets for itself: the client's own credentials and a form body. */
const TOKEN_REQUEST_OWN_HEADERS = new Set([
  "accept",
  "authorization",
  "content-length",
  "content-type",
]);

/**
 * A server's static headers for its token endpoint, which an access proxy in front of the server
 * checks too, without those the token request sets for itself. They belong to the endpoint they are
 * stored with, so there are none for any other.
 */
export function tokenRequestHeaders(
  { headers }: OAuthMaterial,
  forStoredEndpoint: boolean,
): Record<string, string> | undefined {
  if (!headers || !forStoredEndpoint) return undefined;
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !TOKEN_REQUEST_OWN_HEADERS.has(name.toLowerCase())),
  );
}

/** A stdio server's static env is never sent anywhere; only its secrets matter for redaction. */
export function withoutRequestCredentials(material: OAuthMaterial): OAuthMaterial {
  const { secret: _secret, headers: _headers, ...rest } = material;
  return rest;
}

/**
 * Inspects a remote MCP server's RFC 9728 / RFC 8414 OAuth metadata to learn whether signing in
 * needs a pre-registered OAuth client. Degrades safely on any network, timeout or parse failure.
 */
export interface McpOAuthRequirements {
  oauthClientRequired: boolean;
  authorizationServer: string | null;
  /** Set when the authorization server advertises only client-auth methods Rakazo cannot perform. */
  unsupportedAuthMethods?: string[];
}

export async function inspectOAuthRequirements(
  defaultClients: McpOAuthDefaultClientSource,
  network: RemoteTransportDependencies,
  allowPrivateEndpoint: boolean,
  endpoint: string,
  signal?: AbortSignal,
): Promise<McpOAuthRequirements> {
  const none = { oauthClientRequired: false, authorizationServer: null };
  if (!URL.canParse(endpoint)) return none;
  let networkFetch: ReturnType<typeof oauthFetch> | undefined;
  try {
    const serverUrl = new URL(endpoint);
    const defaults = await defaultClients.load();
    networkFetch = oauthFetch(
      endpoint,
      network,
      {},
      allowPrivateEndpoint,
      defaultClients.secrets(),
      defaultListsServer(defaults, endpoint),
    );
    const inspectSignal = combineSignals(signal, AbortSignal.timeout(OAUTH_INSPECT_TIMEOUT_MS));
    const fetchFn: typeof fetch = (input, init) =>
      networkFetch!.fetch(input, {
        ...init,
        signal: init?.signal ? combineSignals(inspectSignal, init.signal) : inspectSignal,
      });
    const resourceMetadata = await discoverOAuthProtectedResourceMetadata(
      serverUrl,
      undefined,
      fetchFn,
    );
    const advertised = resourceMetadata.authorization_servers?.[0];
    if (!advertised || !URL.canParse(advertised)) return none;
    const metadata = await discoverAuthorizationServerMetadata(advertised, { fetchFn });
    if (!metadata) return { oauthClientRequired: false, authorizationServer: advertised };
    if (
      defaultClientApplies(
        defaults,
        {
          oauth: {
            discoveryState: {
              authorizationServerUrl: advertised,
              authorizationServerMetadata: metadata,
            },
          },
        },
        endpoint,
      )
    ) {
      return { oauthClientRequired: false, authorizationServer: advertised };
    }
    const advertisedAuthMethods = metadata.token_endpoint_auth_methods_supported;
    const unsupportedMethods =
      Array.isArray(advertisedAuthMethods) &&
      advertisedAuthMethods.length > 0 &&
      !REGISTRATION_AUTH_METHODS.some((method) => advertisedAuthMethods.includes(method))
        ? advertisedAuthMethods.filter((method): method is string => typeof method === "string")
        : [];
    return {
      oauthClientRequired:
        !metadata.registration_endpoint ||
        unsupportedMethods.length > 0 ||
        mcpOAuthIssuerHint(advertised)?.restrictedRegistration === true,
      authorizationServer: advertised,
      ...(unsupportedMethods.length > 0 ? { unsupportedAuthMethods: unsupportedMethods } : {}),
    };
  } catch {
    return none;
  } finally {
    await networkFetch?.close();
  }
}
