import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformation,
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { McpQueryAuth } from "@rakazo/contracts";
import type { McpOAuthDefaultClients } from "./mcp-oauth-default-clients.js";
import { defaultClientApplies } from "./mcp-oauth-default-clients.js";

export type OAuthState = {
  tokens?: OAuthTokens;
  obtainedAt?: number;
  clientInformation?: OAuthClientInformationMixed;
  discoveryState?: OAuthDiscoveryState;
  redirectUri?: string;
  codeVerifier?: string;
};

export type OAuthMaterial = {
  secret?: string;
  /** Stdio launch arguments. */
  args?: string[];
  env?: Record<string, string>;
  /** Credential files for a stdio server: the env variable that receives the file's
   * path, and the content template, which may use `{{oauth.*}}` references. */
  files?: Record<string, string>;
  queryAuth?: McpQueryAuth | null;
  headers?: Record<string, string>;
  /** A client registered with the authorization server out of band. It is
   * configuration, not SDK state, so it outlives disconnects and replaces
   * dynamic client registration for servers that do not offer it. */
  oauthClient?: PreRegisteredClient;
  oauth?: OAuthState;
  /** Raised whenever the stored OAuth state is discarded, so a write from a flow that
   * began before the discard cannot bring its tokens back. */
  oauthGeneration?: number;
};

/** `authorization_server` binds the client to the server it was first used with,
 * so an MCP server cannot later steer the secret to another one via discovery.
 * `scope` is the space-separated scope to request; it is ours, not part of the
 * client information the SDK sends. */
export type PreRegisteredClient = OAuthClientInformation & {
  authorization_server?: string;
  scope?: string;
  /** Extra authorization request parameters, query-string form. */
  authorization_params?: string;
};

/** The grant a provider holds: tokens and when they were issued. */
export type TokenGrant = Pick<OAuthState, "tokens" | "obtainedAt">;

/** Identifies a grant by its refresh and access token, so servers that never rotate the refresh token still tell grants apart. */
export function grantKey(tokens: OAuthTokens | undefined): string | null {
  return tokens
    ? JSON.stringify([tokens.refresh_token ?? null, tokens.access_token ?? null])
    : null;
}

/** Refresh before expiry to cover clock skew and request time. */
export const TOKEN_REFRESH_SKEW_MS = 60_000;

/** When the access token lapses, if the grant says. */
export function accessTokenExpiresAt(oauth: OAuthState | undefined): number | undefined {
  const lifetimeSeconds = oauth?.tokens?.expires_in;
  if (oauth?.obtainedAt === undefined || lifetimeSeconds === undefined) return undefined;
  return oauth.obtainedAt + lifetimeSeconds * 1000;
}

export function accessTokenExpired(oauth: OAuthState | undefined): boolean {
  const expiresAt = accessTokenExpiresAt(oauth);
  return (
    Boolean(oauth?.tokens?.refresh_token) &&
    expiresAt !== undefined &&
    Date.now() >= expiresAt - TOKEN_REFRESH_SKEW_MS
  );
}

export function applyGrant(oauth: OAuthState, grant: TokenGrant): void {
  if (grant.tokens) oauth.tokens = grant.tokens;
  else delete oauth.tokens;
  if (grant.obtainedAt) oauth.obtainedAt = grant.obtainedAt;
  else delete oauth.obtainedAt;
}

/** A first-use binding may be missing on one side; two different bindings are not the same client. */
export function sameOAuthClient(
  left: PreRegisteredClient | undefined,
  right: PreRegisteredClient | undefined,
): boolean {
  const bound = left?.authorization_server && right?.authorization_server;
  return (
    left?.client_id === right?.client_id &&
    left?.client_secret === right?.client_secret &&
    left?.scope === right?.scope &&
    left?.authorization_params === right?.authorization_params &&
    (!bound || left?.authorization_server === right?.authorization_server)
  );
}

/**
 * The authorization server a flow will send its client to: the binding it carries, else
 * the server its discovery found (a flow that began with an unbound client).
 */
function flowAuthorizationServer(material: OAuthMaterial): string | undefined {
  const bound = material.oauthClient?.authorization_server;
  if (bound) return bound;
  const discovered = material.oauth?.discoveryState?.authorizationServerUrl;
  return discovered ? new URL(discovered).href : undefined;
}

/** Whether a flow targets a server other than the one the stored client is bound to. */
export function conflictsWithBinding(stored: PreRegisteredClient | undefined, flow: OAuthMaterial) {
  const bound = stored?.authorization_server;
  const target = flowAuthorizationServer(flow);
  return Boolean(bound && target && bound !== target);
}

/** What the settings UI may know about a server's OAuth setup; never a credential. */
export type McpOAuthSummary = {
  status: "none" | "connected" | "reconnect";
  clientId: string | null;
  authorizationServer: string | null;
  /** Whether the stored material holds a credential; a lone generation marker holds none. */
  credential: boolean;
  hasBearerToken: boolean;
  hasRequestHeaders?: boolean;
  queryParameter?: string;
  /** An operator default client is configured for this server, so no client needs entering. */
  defaultClient: boolean;
};

/** Whether the material holds anything beyond OAuth bookkeeping. */
export function hasCredential(material: OAuthMaterial): boolean {
  return Boolean(
    material.secret ||
      material.queryAuth ||
      material.args?.length ||
      Object.keys(material.env ?? {}).length ||
      Object.keys(material.files ?? {}).length ||
      Object.keys(material.headers ?? {}).length ||
      material.oauthClient ||
      material.oauth,
  );
}

export function summarize(
  material: OAuthMaterial,
  defaults: McpOAuthDefaultClients,
  endpoint: string | null,
): McpOAuthSummary {
  const status = material.oauth?.tokens ? "connected" : material.oauth ? "reconnect" : "none";
  return {
    status: material.queryAuth ? "none" : status,
    clientId: material.oauthClient?.client_id ?? null,
    authorizationServer:
      material.oauthClient?.authorization_server ??
      material.oauth?.discoveryState?.authorizationServerUrl ??
      null,
    credential: hasCredential(material),
    hasBearerToken: Boolean(material.secret),
    ...(material.queryAuth ? { queryParameter: material.queryAuth.name } : {}),
    ...(Object.values(material.headers ?? {}).some(Boolean) ? { hasRequestHeaders: true } : {}),
    defaultClient: defaultClientApplies(defaults, material, endpoint),
  };
}
