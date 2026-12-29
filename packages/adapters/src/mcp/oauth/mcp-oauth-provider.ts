import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { refreshAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { InvalidGrantError, OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformation,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { parseMcpOAuthAuthorizationParams } from "@rakazo/contracts";
import { ClientError, isAbortError, mcpOAuthIssuerHint } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { REFRESH_REQUEST_TIMEOUT_MS } from "../../locks/refresh-lock.js";
import { MCP_DYNAMIC_REGISTRATION_UNSUPPORTED } from "../mcp-server-health.js";
import { MAX_AUTHORIZATION_URL_LENGTH, validateUrl } from "../mcp-transport.js";
import type { McpOAuthDefaultClient, McpOAuthDefaultClients } from "./mcp-oauth-default-clients.js";
import { deploymentClient } from "./mcp-oauth-default-clients.js";
import {
  McpOAuthRefusedError,
  McpOAuthServerMismatchError,
  McpOAuthStoreError,
  McpReauthorizationRequiredError,
} from "./mcp-oauth-errors.js";
import type {
  OAuthMaterial,
  OAuthState,
  PreRegisteredClient,
  TokenGrant,
} from "./mcp-oauth-material.js";
import {
  accessTokenExpired,
  accessTokenExpiresAt,
  applyGrant,
  grantKey,
  sameOAuthClient,
} from "./mcp-oauth-material.js";

function boundClient(
  client: PreRegisteredClient,
  authorizationServerUrl: string | undefined,
): OAuthClientInformation {
  if (!authorizationServerUrl) throw new Error("MCP OAuth authorization server is unknown");
  if (
    client.authorization_server &&
    client.authorization_server !== new URL(authorizationServerUrl).href
  )
    throw new McpOAuthServerMismatchError();
  const {
    authorization_server: _bound,
    scope: _scope,
    authorization_params: _params,
    ...information
  } = client;
  return information;
}

/** The client a request to the authorization server is made as. */
function resolveClientInformation(
  material: OAuthMaterial,
  defaults: McpOAuthDefaultClients,
  mcpEndpoint: string | null | undefined,
): OAuthClientInformationMixed | undefined {
  if (material.oauthClient)
    return boundClient(
      material.oauthClient,
      material.oauth?.discoveryState?.authorizationServerUrl,
    );
  // The client that began this authorization finishes it, even if the operator replaced the
  // default while the person was away at their provider.
  if (material.oauth?.clientInformation) return material.oauth.clientInformation;
  const fallback = deploymentClient(material, defaults, mcpEndpoint);
  if (!fallback) return undefined;
  return {
    client_id: fallback.client_id,
    ...(fallback.client_secret ? { client_secret: fallback.client_secret } : {}),
  };
}

export class McpCredentialRefusedError extends Error {}

export function isCredentialRefusal(error: unknown): boolean {
  return error instanceof McpCredentialRefusedError || error instanceof McpOAuthServerMismatchError;
}

/**
 * Writes the provider's material. `storedGrantKey` is the `grantKey` of the
 * grant this provider last saw in storage; when given, the write keeps the stored
 * grant if another process has since changed it, and returns that grant.
 * Writes carrying newly issued tokens omit it and always win.
 */
type PersistMaterial = (
  material: OAuthMaterial,
  storedGrantKey?: string | null,
) => Promise<TokenGrant | undefined>;

export type ProviderOptions = {
  additionalAccount?: boolean;
  redirectUri?: string;
  state?: string;
  onAuthorization?: (url: URL) => void;
  onPersisted?: (record?: { id: string; ref: string; material: OAuthMaterial }) => void;
  /** Renews the grant under the server's credential lock and returns the grant now stored. */
  refresh?: (heldRefreshToken: string) => Promise<TokenGrant>;
  /** The instance opt-in that lets OAuth URLs use plain HTTP on a private network. */
  allowPrivateEndpoint?: boolean;
  /** Clients the operator registered for every user; never stored with a user's credential. */
  defaultClients?: McpOAuthDefaultClients;
  /** The MCP server's endpoint, which decides whether a default client may be used. */
  mcpEndpoint?: string | null;
  /**
   * Keep OAuth writes in memory: `"pre-grant"` holds everything except newly issued tokens from
   * `saveTokens`; `"all"` also holds `saveTokens` until `prepareForCompletion` runs.
   */
  deferPersist?: "pre-grant" | "all";
};

/** The OpenID Connect scope that asks the authorization server for a refresh token. */
const OFFLINE_ACCESS = "offline_access";

// RFC 8707 resource binding: only accept a self-declared canonical resource
// that is itself a well-formed HTTPS (or localhost) URL. Providers like Brex
// advertise an internal alias for their public origin, so cross-host
// resources are allowed, but malformed or cleartext resources are rejected
// and the SDK falls back to deriving the resource from the server URL.
// A client whose authorization parameters blank `resource` sends none: an authorization
// server that takes the audience from the scopes can refuse the advertised resource.
function canonicalResource(
  resource: string | undefined,
  client: { authorization_params?: string } | undefined,
  allowPrivateEndpoint = false,
): URL | undefined {
  if (!resource) return undefined;
  if ("resource" in parseMcpOAuthAuthorizationParams(client?.authorization_params ?? ""))
    return undefined;
  try {
    const url = validateUrl(resource, { allowPrivateEndpoint });
    // The SDK sends `href`, which parsing normalizes (`https://host` gains a slash), but
    // authorization servers may compare the advertised identifier exactly.
    return Object.defineProperty(url, "href", { value: resource });
  } catch {
    return undefined;
  }
}

/**
 * The SDK requests the scopes the resource publishes (RFC 9728). `offline_access`
 * is an authorization-server scope, so it never appears there, yet servers such as
 * OpenIddict and Entra issue a refresh token only when it is requested. Without it
 * the connection lapses with the first access token and asks for a reconnect.
 * Those servers issue the refresh token without `prompt=consent`, which would
 * force a consent screen on every reconnect; a server that needs it can get it
 * through the client's `authorization_params`.
 */
function requestOfflineAccess(
  authorizationUrl: URL,
  discovery: OAuthDiscoveryState | undefined,
): void {
  // Without a requested scope the server applies its defaults; `offline_access`
  // alone would narrow the grant to no API scope at all.
  const scope = authorizationUrl.searchParams.get("scope");
  if (!scope) return;
  if (!discovery?.authorizationServerMetadata?.scopes_supported?.includes(OFFLINE_ACCESS)) return;
  const scopes = scope.split(/\s+/);
  if (scopes.includes(OFFLINE_ACCESS)) return;
  authorizationUrl.searchParams.set("scope", [...scopes, OFFLINE_ACCESS].join(" "));
}

/**
 * Client-authentication methods this client can perform, most preferred first: a
 * public client proving itself with PKCE, then a secret in the body, then one in
 * a Basic header. Anything else (`private_key_jwt`, mTLS) needs key material
 * this client does not hold.
 */
export const REGISTRATION_AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];

/**
 * The client-authentication method to register with (RFC 7591).
 *
 * A public client -- `none`, holding no secret and proving itself with PKCE -- is
 * the right shape here, but asserting it unconditionally breaks registration
 * outright on an authorization server that does not offer it: the server rejects
 * the whole document with `invalid_client_metadata` rather than registering us
 * with a method it prefers. So the choice follows what the server advertises
 * (RFC 8414), narrowed to the methods above.
 *
 * When the server advertises nothing, the field is omitted so the server applies
 * its own default -- `client_secret_basic` per RFC 8414 S2. A registration that
 * comes back with a client secret is stored and used like any other; the SDK
 * picks the matching method for the token request from the same metadata.
 *
 * A server that advertises methods but none this client can perform is a
 * different case, and omitting the field there would quietly register for
 * `client_secret_basic` -- a method it never offered -- leaving a client that
 * cannot authenticate. Only a client registered out of band can sign in to such
 * a server, which is what the pre-registered client exists for.
 */
function registrationAuthMethod(discovery: OAuthDiscoveryState | undefined): string | undefined {
  const advertised = discovery?.authorizationServerMetadata?.token_endpoint_auth_methods_supported;
  if (!Array.isArray(advertised) || advertised.length === 0) return undefined;
  const usable = REGISTRATION_AUTH_METHODS.find((method) => advertised.includes(method));
  if (!usable)
    throw new Error(
      `${MCP_DYNAMIC_REGISTRATION_UNSUPPORTED} with a client-authentication method this client can perform; it accepts only ${advertised.join(", ")}`,
    );
  return usable;
}

/** One SDK OAuth provider backed by the same encrypted material used at runtime. */
export class StoredMcpOAuthProvider implements OAuthClientProvider {
  authorizationUrl?: URL;
  private readonly runtimeState = randomUUID();
  private persistQueue = Promise.resolve();
  private refreshing?: Promise<void>;
  /** The stored grant `wrapFetch` last handed the SDK in place of a token response. */
  private served?: OAuthTokens;
  /** The grant storage held when this provider last read or wrote it. */
  private storedGrantKey: string | null;
  private deferPersist: "none" | "pre-grant" | "all";
  private readonly verifiersByChallenge = new Map<string, string>();
  private authorizationPending?: Promise<void>;
  private completing = false;

  constructor(
    readonly serverId: string,
    private readonly material: OAuthMaterial,
    private readonly persistMaterial: PersistMaterial,
    private readonly options: ProviderOptions = {},
  ) {
    this.storedGrantKey = grantKey(material.oauth?.tokens);
    this.deferPersist = options.deferPersist ?? "none";
    if (options.redirectUri) {
      this.material.oauth = { ...(this.material.oauth ?? {}), redirectUri: options.redirectUri };
    }
  }

  /**
   * Whether a held access token is still lapsed only because renewing it failed for now: a
   * refused refresh drops the grant, so a refresh token still held here can be tried again.
   */
  get renewalPending(): boolean {
    return Boolean(
      this.options.refresh &&
        this.material.oauth?.tokens?.refresh_token &&
        accessTokenExpired(this.material.oauth),
    );
  }

  get redirectUrl(): string | undefined {
    return this.options.redirectUri ?? this.material.oauth?.redirectUri;
  }

  get clientMetadata(): OAuthClientMetadata {
    const redirectUri = this.redirectUrl;
    if (!redirectUri) throw new McpReauthorizationRequiredError(this.serverId);
    const hostname = new URL(redirectUri).hostname;
    const applicationType = hostname === "localhost" || hostname === "127.0.0.1" ? "native" : "web";
    // Only a registration this client is about to make has to match the server; a
    // pre-registered client was given its method out of band, and this document is
    // then read for its scope alone.
    const discovery = this.discoveryState();
    const registering =
      !this.material.oauthClient &&
      !this.material.oauth?.clientInformation &&
      !this.deploymentClient();
    if (
      registering &&
      mcpOAuthIssuerHint(discovery?.authorizationServerUrl)?.restrictedRegistration
    )
      throw new Error(MCP_DYNAMIC_REGISTRATION_UNSUPPORTED);
    const authMethod = registering ? registrationAuthMethod(discovery) : undefined;
    const grants = discovery?.authorizationServerMetadata?.grant_types_supported;
    return {
      redirect_uris: [redirectUri],
      client_name: "Rakazo",
      grant_types:
        grants?.length && !grants.includes("refresh_token")
          ? ["authorization_code"]
          : ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(authMethod ? { token_endpoint_auth_method: authMethod } : {}),
      application_type: applicationType,
      ...(this.configuredScope ? { scope: this.configuredScope } : {}),
    } as OAuthClientMetadata;
  }

  /** The scope configured with the pre-registered or default client, if any. */
  get configuredScope(): string | undefined {
    return (this.material.oauthClient ?? this.deploymentClient())?.scope;
  }

  private deploymentClient(): McpOAuthDefaultClient | undefined {
    return deploymentClient(
      this.material,
      this.options.defaultClients ?? {},
      this.options.mcpEndpoint,
    );
  }

  /** Whether the client in use is the operator's default, registered with the web redirect. */
  usesDefaultClient(): boolean {
    return this.deploymentClient() !== undefined;
  }

  state(): string {
    return this.options.state ?? this.runtimeState;
  }
  clientInformation(): OAuthClientInformationMixed | undefined {
    const client = this.material.oauthClient;
    if (!client)
      return resolveClientInformation(
        this.material,
        this.options.defaultClients ?? {},
        this.options.mcpEndpoint,
      );
    // The SDK saves discovery before asking for the client, so this is the server
    // about to receive it. The first one is kept and written with the next persist.
    const server = this.material.oauth?.discoveryState?.authorizationServerUrl;
    const information = boundClient(client, server);
    if (!client.authorization_server && server)
      this.material.oauthClient = { ...client, authorization_server: new URL(server).href };
    return information;
  }
  /** Dynamically registered client held in this flow's OAuth state, without applying fallbacks. */
  get sessionClientInformation(): OAuthClientInformationMixed | undefined {
    return this.material.oauth?.clientInformation;
  }
  /** Allow `saveTokens` to commit newly issued tokens; keep pre-grant writes deferred when requested. */
  prepareForCompletion(deferPreGrant: boolean): void {
    this.completing = true;
    this.deferPersist = deferPreGrant ? "pre-grant" : "none";
  }
  /**
   * Take the binding another flow saved for this same client, so the code exchange checks
   * against it instead of this flow's own (possibly different) choice.
   */
  adoptClientBinding(stored: PreRegisteredClient | undefined): void {
    const client = this.material.oauthClient;
    const bound = stored?.authorization_server;
    if (!client || !bound || !sameOAuthClient(client, stored)) return;
    this.material.oauthClient = { ...client, authorization_server: bound };
  }
  async saveClientInformation(value: OAuthClientInformationMixed): Promise<void> {
    if (this.authorizationUrl && !this.completing) return;
    // The SDK echoes the client it was handed back here, stamped with the issuer. The default
    // lives in the deployment's settings: stored, it would freeze a rotated secret in each user's copy.
    if (this.deploymentClient()?.client_id === value.client_id) return;
    this.oauth().clientInformation = value;
    await this.persist();
  }
  /**
   * Some providers return a JSON-RPC error with HTTP 200 after access-token
   * expiry, so the SDK's 401-driven refresh does not run. Renew from the stored
   * expiry before returning a token that has lapsed.
   */
  async tokens({
    allowStale = true,
  }: {
    allowStale?: boolean;
  } = {}): Promise<OAuthTokens | undefined> {
    if (this.options.refresh && accessTokenExpired(this.material.oauth)) {
      // Transient setup or transport failures must not discard a usable token.
      const refresh = this.renew();
      if (allowStale) {
        await bestEffort(
          "renew MCP access token",
          refresh.catch((error: unknown) => {
            if (isAbortError(error)) throw error;
            const reason =
              error instanceof OAuthError
                ? error.errorCode
                : error instanceof Error
                  ? error.name
                  : "UnknownError";
            throw new Error(`MCP token renewal failed (${reason})`);
          }),
        );
      } else await refresh;
    }
    return this.material.oauth?.tokens;
  }

  /**
   * After a 401 or 403 the SDK refreshes on its own through the transport's
   * fetch. Serve that token request from the locked refresh, so processes share
   * one refresh and never send a refresh token storage has already replaced.
   */
  wrapFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
    return async (input, init) => {
      const body = init?.body instanceof URLSearchParams ? init.body : undefined;
      if (!this.options.refresh || body?.get("grant_type") !== "refresh_token")
        return fetch(input, init);
      // Skip it when a concurrent request already renewed the token the SDK read.
      if (body.get("refresh_token") === this.material.oauth?.tokens?.refresh_token) {
        try {
          await this.renew();
        } catch {
          // The SDK starts re-authorization, which drops the grant, on any other failure.
          return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
        }
      }
      const tokens = this.material.oauth?.tokens;
      this.served = tokens;
      return tokens
        ? Response.json(tokens)
        : Response.json({ error: "invalid_grant" }, { status: 400 });
    };
  }

  /**
   * The server refused the held access token before its stated expiry. Renew it, or drop
   * it so the server reads as needing a reconnect when no refresh can replace it.
   */
  async replaceRejectedToken(): Promise<void> {
    const held = this.material.oauth?.tokens;
    await this.renew();
    if (held && this.material.oauth?.tokens === held) await this.invalidateCredentials("tokens");
    // The drop keeps a grant stored meanwhile, as when the user reconnected during the request.
    const tokens = this.material.oauth?.tokens;
    if (tokens && tokens !== held) return;
    throw new McpReauthorizationRequiredError(this.serverId);
  }

  /** Renews under the credential lock; concurrent callers share one refresh. */
  private renew(): Promise<void> {
    this.refreshing ??= this.refreshHeldGrant().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async refreshHeldGrant(): Promise<void> {
    const oauth = this.material.oauth;
    const held = oauth?.tokens;
    if (!oauth || !held?.refresh_token || !this.options.refresh) return;
    let grant: TokenGrant;
    try {
      grant = await this.options.refresh(held.refresh_token);
    } catch (error) {
      if (isCredentialRefusal(error) && this.material.oauth === oauth && oauth.tokens === held)
        applyGrant(oauth, {});
      throw error;
    }
    // A write that landed while the refresh ran is newer than the grant it replaced.
    if (this.material.oauth !== oauth || oauth.tokens !== held) return;
    applyGrant(oauth, grant);
    this.storedGrantKey = grantKey(grant.tokens);
  }

  async saveTokens(value: OAuthTokens): Promise<void> {
    const oauth = this.oauth();
    // The locked refresh behind `wrapFetch` already stored this grant.
    if (this.served && oauth.tokens === this.served && isDeepStrictEqual(value, this.served))
      return;
    oauth.tokens = value;
    oauth.obtainedAt = Date.now();
    await this.persist(true);
  }
  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.options.onAuthorization) {
      // Runtime re-auth needs the user, who starts a fresh sign-in that checks its own URL;
      // drop the dead tokens so status reads "reconnect".
      await this.invalidateCredentials("tokens");
      throw new McpReauthorizationRequiredError(this.serverId);
    }
    while (this.authorizationPending) await this.authorizationPending;
    if (this.authorizationUrl) return;
    // When the MCP server challenges, the SDK prefers the scopes that server names.
    if (this.configuredScope) url.searchParams.set("scope", this.configuredScope);
    let authorizationUrl: URL;
    try {
      authorizationUrl = validateUrl(url, {
        allowHttpLocalhost: true,
        allowPrivateEndpoint: this.options.allowPrivateEndpoint,
        maxUrlLength: MAX_AUTHORIZATION_URL_LENGTH,
      });
    } catch (error) {
      throw new McpOAuthRefusedError(error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
    const discovery = this.material.oauthClient ? this.material.oauth?.discoveryState : undefined;
    // A client entered without parameters gets its issuer's defaults (e.g. the ones that return
    // a refresh token); configured parameters, a deployment client's included, are used as set.
    const extra =
      (this.material.oauthClient ?? this.deploymentClient())?.authorization_params ||
      mcpOAuthIssuerHint(discovery?.authorizationServerUrl)?.defaultAuthorizationParams;
    if (extra) {
      for (const [key, value] of Object.entries(parseMcpOAuthAuthorizationParams(extra)))
        if (key !== "resource" && !authorizationUrl.searchParams.has(key))
          authorizationUrl.searchParams.set(key, value);
    }
    if (
      this.options.additionalAccount &&
      mcpOAuthIssuerHint(this.material.oauth?.discoveryState?.authorizationServerUrl)?.accountPicker
    ) {
      const params = authorizationUrl.searchParams;
      const prompts = new Set((params.get("prompt") ?? "").split(/\s+/).filter(Boolean));
      prompts.delete("none");
      prompts.add("select_account");
      params.set("prompt", [...prompts].join(" "));
    }
    requestOfflineAccess(authorizationUrl, this.material.oauth?.discoveryState);
    // Configured parameters are added after validation; keep the final URL within bounds too.
    if (authorizationUrl.href.length > MAX_AUTHORIZATION_URL_LENGTH)
      throw new McpOAuthRefusedError(
        `MCP authorization URL exceeds ${MAX_AUTHORIZATION_URL_LENGTH} characters`,
      );
    this.authorizationUrl = authorizationUrl;
    const challenge = authorizationUrl.searchParams.get("code_challenge");
    const matched = challenge ? this.verifiersByChallenge.get(challenge) : undefined;
    if (matched && this.material.oauth?.codeVerifier !== matched) {
      this.oauth().codeVerifier = matched;
      let persistFailed = false;
      let persistError: unknown;
      const finish = (async () => {
        try {
          await this.persist();
        } catch (error) {
          this.authorizationUrl = undefined;
          persistFailed = true;
          persistError = error;
          return;
        } finally {
          this.authorizationPending = undefined;
        }
        this.options.onAuthorization?.(authorizationUrl);
      })();
      this.authorizationPending = finish;
      await finish;
      if (persistFailed) throw persistError;
      return;
    }
    this.options.onAuthorization(authorizationUrl);
  }
  async saveCodeVerifier(value: string): Promise<void> {
    if (this.authorizationUrl) return;
    this.verifiersByChallenge.set(createHash("sha256").update(value).digest("base64url"), value);
    this.verifiersByChallenge.set(value, value);
    this.oauth().codeVerifier = value;
    await this.persist();
  }
  codeVerifier(): string {
    const verifier = this.material.oauth?.codeVerifier;
    if (!verifier) throw new Error("OAuth PKCE verifier is missing");
    return verifier;
  }
  async validateResourceURL(_serverUrl: string | URL, resource?: string): Promise<URL | undefined> {
    return canonicalResource(
      resource,
      this.material.oauthClient ?? this.deploymentClient(),
      this.options.allowPrivateEndpoint,
    );
  }
  async saveDiscoveryState(value: OAuthDiscoveryState): Promise<void> {
    if (this.authorizationUrl && !this.completing) return;
    this.oauth().discoveryState = value;
    await this.persist();
  }
  /** When the held access token lapses, if the grant says. */
  accessTokenExpiresAt(): number | undefined {
    return accessTokenExpiresAt(this.material.oauth);
  }
  discoveryState(): OAuthDiscoveryState | undefined {
    return this.material.oauth?.discoveryState;
  }
  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    if (scope === "all" || scope === "verifier") this.verifiersByChallenge.clear();
    if (scope === "all") {
      const redirectUri = this.redirectUrl;
      this.material.oauth = redirectUri ? { redirectUri } : undefined;
    } else if (this.material.oauth) {
      if (scope === "client") delete this.material.oauth.clientInformation;
      if (scope === "tokens") {
        delete this.material.oauth.tokens;
        delete this.material.oauth.obtainedAt;
      }
      if (scope === "verifier") delete this.material.oauth.codeVerifier;
      if (scope === "discovery") delete this.material.oauth.discoveryState;
    }
    await this.persist();
  }

  private oauth(): OAuthState {
    if (!this.material.oauth) this.material.oauth = {};
    return this.material.oauth;
  }

  /** `issued` marks a write carrying tokens the server just issued, which replace any stored grant. */
  private async persist(issued = false): Promise<void> {
    if (this.deferPersist === "all" || (this.deferPersist === "pre-grant" && !issued)) return;
    const snapshot = structuredClone(this.material);
    const held = this.material.oauth?.tokens;
    const storedGrantKey = issued ? undefined : this.storedGrantKey;
    const write = async () => {
      let kept: TokenGrant | undefined;
      try {
        kept = await this.persistMaterial(snapshot, storedGrantKey);
      } catch (error) {
        if (isCredentialRefusal(error) || error instanceof ClientError) throw error;
        throw new McpOAuthStoreError(error);
      }
      const oauth = this.material.oauth;
      if (kept && oauth && oauth.tokens === held) applyGrant(oauth, kept);
      this.storedGrantKey = grantKey((kept ?? snapshot.oauth)?.tokens);
    };
    // A failed write rejects its caller but must not block the next snapshot.
    this.persistQueue = this.persistQueue.then(write, write);
    await this.persistQueue;
  }
}

/** One refresh-token grant against the stored authorization server. */
export async function requestRefresh(
  material: OAuthMaterial,
  refreshToken: string,
  fetchFn: typeof fetch,
  allowPrivateEndpoint: boolean,
  defaultClients: McpOAuthDefaultClients,
  mcpEndpoint: string | null,
  /** The saved defaults were all read, so a missing client was removed, not misread. */
  defaultsIntact: boolean,
): Promise<OAuthTokens> {
  const discovery = material.oauth?.discoveryState;
  const clientInformation = resolveClientInformation(material, defaultClients, mcpEndpoint);
  if (!discovery?.authorizationServerUrl) throw new Error("MCP OAuth state cannot refresh");
  // Only an admin removing the default client that signed this grant in leaves it without one:
  // the grant can never renew, so it is dropped and the user signs in again.
  if (!clientInformation) {
    if (defaultsIntact) throw new InvalidGrantError("The OAuth client was removed");
    throw new Error("MCP OAuth state cannot refresh");
  }
  return refreshAuthorization(discovery.authorizationServerUrl, {
    metadata: discovery.authorizationServerMetadata,
    clientInformation,
    refreshToken,
    resource: canonicalResource(
      discovery.resourceMetadata?.resource,
      material.oauthClient ?? deploymentClient(material, defaultClients, mcpEndpoint),
      allowPrivateEndpoint,
    ),
    fetchFn: (input, init) =>
      fetchFn(input, { ...init, signal: AbortSignal.timeout(REFRESH_REQUEST_TIMEOUT_MS) }),
  });
}
