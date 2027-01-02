import { randomUUID } from "node:crypto";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InvalidGrantError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { SecretStore } from "@rakazo/adapter-kit";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import type { RpcInput, RpcOutput } from "@rakazo/contracts";
import { mcpOAuthStatePrefix } from "@rakazo/contracts";
import { GOOGLE_MCP_ENDPOINTS, normalizeMcpEndpoint } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { mcpServerIn, runAsSystem, runAsTenant, serverSecretIn } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { PersonalServer } from "./mcp-oauth-reuse.js";
import { reusableClient } from "./mcp-oauth-reuse.js";
import { commitMaterial, lockMcpOAuthMaterial, snapshotMaterial } from "./mcp-oauth-storage.js";

export { lockMcpOAuthMaterial } from "./mcp-oauth-storage.js";

import { withRefreshLock } from "../../locks/refresh-lock.js";
import type { SecretCleanup, SecretCleanupDeps } from "../../secrets/secret-cleanup.js";
import { attemptSecretCleanup, cleanUpUnsavedSecret } from "../../secrets/secret-cleanup.js";
import { persistPreparedSecret } from "../../secrets/secret-persistence.js";
import { holdSecretNotifications } from "../../secrets/secret-store-factory.js";
import { needsMcpOAuthClient, refusedRegistration } from "../mcp-server-health.js";
import type { RemoteTransportDependencies } from "../remote-mcp.js";
import { dropIncompatibleDcrClient, shouldDeferPreGrantOnComplete } from "./mcp-oauth-dcr.js";
import type {
  McpOAuthDefaultClientSource,
  McpOAuthDefaultClients,
} from "./mcp-oauth-default-clients.js";
import { defaultListsServer, fixedMcpOAuthDefaultClients } from "./mcp-oauth-default-clients.js";
import {
  McpOAuthClientRequiredError,
  McpOAuthRefusedError,
  McpOAuthServerMismatchError,
  McpOAuthUnsupportedAuthError,
} from "./mcp-oauth-errors.js";
import type { McpOAuthSummary, OAuthMaterial, TokenGrant } from "./mcp-oauth-material.js";
import {
  accessTokenExpired,
  accessTokenExpiresAt,
  applyGrant,
  conflictsWithBinding,
  grantKey,
  hasCredential,
  sameOAuthClient,
  summarize,
} from "./mcp-oauth-material.js";
import type { McpOAuthRequirements } from "./mcp-oauth-network.js";
import {
  authorizeAtIssuer,
  inspectOAuthRequirements,
  oauthFetch,
  startRemoteAuthorization,
  tokenRequestHeaders,
  withoutRequestCredentials,
} from "./mcp-oauth-network.js";
import type { ProviderOptions } from "./mcp-oauth-provider.js";
import {
  isCredentialRefusal,
  McpCredentialRefusedError,
  requestRefresh,
  StoredMcpOAuthProvider,
} from "./mcp-oauth-provider.js";

export {
  accessTokenExpiresAt,
  type McpOAuthSummary,
  type OAuthMaterial,
  TOKEN_REFRESH_SKEW_MS,
} from "./mcp-oauth-material.js";
export { StoredMcpOAuthProvider } from "./mcp-oauth-provider.js";

type McpOAuthCard = NonNullable<RpcInput<"mcp/oauth/begin">["card"]>;
type OAuthSessionMaterial = OAuthMaterial & { approvalCard?: McpOAuthCard };

type ServerRef = { id: string; endpoint: string | null; secretId: string | null };
type ActorRef = { spaceId: string; userId: string };

const SESSION_INVALID = "MCP OAuth session is invalid or expired";
const TOO_MANY_PENDING = "Too many pending MCP authorization attempts; wait and try again";

type Pending = {
  serverId: string;
  spaceId: string;
  userId: string;
  /** The MCP endpoint, or for a stdio server (which has none) its authorization server. */
  endpoint: string;
  stdio: boolean;
  /** The stored authorization generation this flow began at. */
  generation: number;
  provider: StoredMcpOAuthProvider;
  /** The bot that gets the server once this sign-in finishes. */
  botId: string | null;
  card?: McpOAuthCard;
  createdAt: number;
  expiry?: ReturnType<typeof setTimeout>;
};

const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING_SESSIONS = 100;

/**
 * Where a sign-in is sent back when the authorization server registers only loopback
 * redirects. Nothing listens there: the desktop app reads the code from the navigation
 * itself, and RFC 8252 has servers accept any port on a loopback redirect.
 */
export const MCP_LOOPBACK_REDIRECT_URI = "http://127.0.0.1:53682/callback";

export class McpOAuthBroker {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    private readonly network: RemoteTransportDependencies = {},
    private readonly allowPrivateEndpoint = false,
    /** The queue that retries removing a store entry a failed refresh left behind. */
    private readonly cleanupJobs?: SecretCleanupDeps["jobs"],
    /** Clients the operator registered for every user, keyed by authorization server. */
    private readonly defaultClients: McpOAuthDefaultClientSource = fixedMcpOAuthDefaultClients(),
  ) {}

  /** Secrets that sit outside any user's credential and must still never be shown. */
  defaultClientSecrets(): string[] {
    return this.defaultClients.secrets();
  }

  /**
   * Inspects a remote MCP server's RFC 9728 / RFC 8414 OAuth metadata to learn whether signing in
   * needs a pre-registered OAuth client. Degrades safely on any network, timeout or parse failure.
   */
  async inspectOAuthRequirements(
    endpoint: string,
    signal?: AbortSignal,
  ): Promise<McpOAuthRequirements> {
    return inspectOAuthRequirements(
      this.defaultClients,
      this.network,
      this.allowPrivateEndpoint,
      endpoint,
      signal,
    );
  }

  async statusFor(server: ServerRef, context: ActorRef): Promise<McpOAuthSummary["status"]> {
    return (await this.summaryFor(server, context)).status;
  }

  async summaryFor(server: PersonalServer, context: ActorRef): Promise<McpOAuthSummary> {
    const { material } = await this.loadMaterial(server, context);
    const defaults = await this.defaultClients.load();
    const summary = summarize(material, defaults, server.endpoint);
    if (!server.accountOfId && (await this.reusableClient(server, context, material, defaults)))
      summary.defaultClient = true;
    return summary;
  }

  async summaryForCiphertext(
    ciphertext: string | undefined,
    recordId: string | undefined,
    endpoint: string | null,
  ): Promise<McpOAuthSummary> {
    const [material, defaults] = await Promise.all([
      ciphertext && recordId ? this.read(ciphertext, recordId) : {},
      this.defaultClients.load(),
    ]);
    return summarize(material, defaults, endpoint);
  }

  async providerFor(
    server: ServerRef,
    context: ActorRef,
    loaded?: { material: OAuthMaterial; secretId?: string },
    onPersisted?: ProviderOptions["onPersisted"],
  ): Promise<StoredMcpOAuthProvider | undefined> {
    const material = loaded ?? (await this.loadMaterial(server, context));
    if (!material.material.oauth) return undefined;
    const defaultClients = await this.defaultClients.load();
    return this.createProvider(server, context, material, { onPersisted, defaultClients });
  }

  private reusableClient(
    server: PersonalServer,
    context: ActorRef,
    material: OAuthMaterial,
    defaults: McpOAuthDefaultClients,
  ) {
    return reusableClient(
      this.prisma,
      server,
      context,
      material,
      defaults,
      async (parent) => (await this.loadMaterial(parent, context)).material.oauthClient,
    );
  }

  private async prepareAccountClient(
    server: PersonalServer & { revision: number },
    context: ActorRef,
    materialBefore: OAuthMaterial,
    defaults: McpOAuthDefaultClients,
  ) {
    const source = await this.reusableClient(server, context, materialBefore, defaults);
    if (!source) return;
    const { parent, parentWhere, oauthClient } = source;
    const snapshot = await this.prisma.$transaction((tx) =>
      snapshotMaterial(tx, server.id, context, server.endpoint),
    );
    const material: OAuthMaterial = snapshot.secret
      ? await this.read(snapshot.secret.ciphertext, snapshot.secret.id)
      : {};
    if (
      material.oauthClient ||
      material.oauth?.tokens ||
      material.oauth?.clientInformation ||
      material.secret ||
      Object.keys(material.headers ?? {}).length
    )
      return;
    // Discard partial discovery from a failed attempt without a client.
    if (material.oauth) {
      delete material.oauth;
      material.oauthGeneration = (material.oauthGeneration ?? 0) + 1;
    }
    material.oauthClient = oauthClient;
    const stored = await this.putMaterial(material, context);
    const revision = await persistPreparedSecret(this.prisma, this.secrets, stored, () =>
      this.prisma.$transaction(async (tx) => {
        for (const id of [parent.id, server.id].sort()) await lockMcpOAuthMaterial(tx, id);
        const source = await tx.mcpServer.findFirst({
          where: { ...parentWhere, secretId: parent.secretId },
          select: { id: true },
        });
        const child = await tx.mcpServer.findFirst({
          where: {
            id: server.id,
            userId: context.userId,
            enabled: true,
            accountOfId: server.accountOfId,
            organizationId: null,
            revision: server.revision,
          },
          select: { id: true },
        });
        const committed =
          source && child && (await commitMaterial(tx, server.id, context, snapshot, stored, true));
        if (!committed)
          throw new McpOAuthRefusedError("The account changed. Try signing in again.");
        return committed.revision;
      }),
    );
    return { material, secretId: stored.id, revision };
  }

  async begin(
    input: ActorRef & RpcInput<"mcp/oauth/begin"> & { redirectUri: string; botId?: string },
  ): Promise<RpcOutput<"mcp/oauth/begin">> {
    const server = await this.prisma.mcpServer.findFirst({
      where: {
        id: input.serverId,
        ...mcpServerIn(input),
        enabled: true,
      },
    });
    if (!server) throw new McpOAuthRefusedError("MCP server endpoint is required for OAuth");
    if (
      input.expectedEndpoint &&
      normalizeMcpEndpoint(server.endpoint) !== normalizeMcpEndpoint(input.expectedEndpoint)
    )
      throw new McpOAuthRefusedError("The server address changed. Reopen the connection card.");
    const context = { spaceId: input.spaceId, userId: input.userId };
    let loaded = await this.loadMaterial(server, context);
    const defaultClients = await this.defaultClients.load();
    if (!loaded.material.oauthClient && !loaded.material.oauth?.tokens) {
      const inherited = await this.prepareAccountClient(
        server,
        context,
        loaded.material,
        defaultClients,
      );
      if (inherited) {
        loaded = inherited;
        server.revision = inherited.revision;
      }
    }
    // A stdio server has no MCP endpoint; OAuth runs against its authorization server.
    const target = server.endpoint ?? loaded.material.oauthClient?.authorization_server;
    if (!target) throw new McpOAuthRefusedError("MCP server endpoint is required for OAuth");
    await this.sweepExpiredPending();
    let actorPending = 0;
    for (const pending of this.pending.values()) {
      if (pending.spaceId === input.spaceId && pending.userId === input.userId) {
        actorPending += 1;
      }
    }
    if (actorPending >= MAX_PENDING_SESSIONS) {
      throw new McpOAuthRefusedError(TOO_MANY_PENDING);
    }
    const activeCount = await this.prisma.mcpOAuthSession.count({
      where: { spaceId: input.spaceId, userId: input.userId },
    });
    if (activeCount >= MAX_PENDING_SESSIONS) {
      throw new McpOAuthRefusedError(TOO_MANY_PENDING);
    }
    const sessionId = `${mcpOAuthStatePrefix(input.client)}${randomUUID()}`;
    const redirectUri = server.loopbackOAuthRedirect
      ? MCP_LOOPBACK_REDIRECT_URI
      : input.redirectUri;
    let authorizationUrl: URL | undefined;
    const incompatibleDcrClient = dropIncompatibleDcrClient(loaded.material, redirectUri);
    // A registration shared across services must use metadata from the issuer itself.
    const atIssuerOnly =
      (loaded.material.oauthClient?.authorization_server === "https://accounts.google.com/" &&
        !!server.endpoint &&
        GOOGLE_MCP_ENDPOINTS.includes(server.endpoint)) ||
      (!loaded.material.oauthClient &&
        !loaded.material.oauth?.clientInformation &&
        defaultListsServer(defaultClients, server.endpoint));
    // The SDK reuses saved discovery instead of discovering again. What an earlier sign-in saved
    // may have come from the MCP server's own metadata, so a default never pairs with it.
    if (atIssuerOnly && loaded.material.oauth) delete loaded.material.oauth.discoveryState;
    const provider = this.createProvider(server, context, loaded, {
      defaultClients,
      redirectUri,
      state: sessionId,
      additionalAccount: Boolean(server.accountOfId && !loaded.material.oauth?.tokens),
      deferPersist: incompatibleDcrClient ? "all" : undefined,
      onAuthorization: (url) => {
        authorizationUrl = url;
      },
    });
    // Never destroy working tokens here: if this attempt fails (network error,
    // cancelled popup), the server keeps its valid connection. The SDK itself
    // invalidates dead tokens when a refresh is rejected with invalid_grant.
    const networkFetch = oauthFetch(
      target,
      this.network,
      server.endpoint ? loaded.material : withoutRequestCredentials(loaded.material),
      this.allowPrivateEndpoint,
      this.defaultClientSecrets(),
      atIssuerOnly,
    );
    let retryOnLoopback = false;
    try {
      if (server.endpoint)
        await startRemoteAuthorization(
          provider,
          new URL(server.endpoint),
          networkFetch,
          () => authorizationUrl !== undefined,
        );
      else {
        // tokens() renews an expiring grant first; a grant still expired afterwards (no
        // refresh token, or the refresh keeps failing) cannot start the process, so the
        // user re-authorizes instead of being told it is connected.
        const tokens = await provider.tokens();
        const expiresAt = accessTokenExpiresAt(loaded.material.oauth);
        if (!tokens || (expiresAt !== undefined && Date.now() >= expiresAt))
          await authorizeAtIssuer(provider, target, provider.wrapFetch(networkFetch.fetch));
      }
    } catch (error) {
      if (
        error instanceof McpOAuthServerMismatchError ||
        error instanceof McpOAuthUnsupportedAuthError
      )
        throw error;
      if (
        needsMcpOAuthClient(error) ||
        (!loaded.material.oauthClient &&
          !networkFetch.refusedRedirect() &&
          refusedRegistration(networkFetch.failedRequest(), provider.discoveryState()))
      )
        throw new McpOAuthClientRequiredError(
          server.revision,
          provider.discoveryState()?.authorizationServerUrl,
        );
      // A client entered by hand was registered with its own redirect; only a registration
      // this attempt made can be made again with another one.
      retryOnLoopback =
        !authorizationUrl &&
        input.capturesLoopback === true &&
        redirectUri !== MCP_LOOPBACK_REDIRECT_URI &&
        !loaded.material.oauthClient &&
        !provider.usesDefaultClient() &&
        networkFetch.refusedRedirect();
      if (!authorizationUrl && !retryOnLoopback)
        throw networkFetch.publicError(error, "Could not start MCP OAuth");
    } finally {
      await networkFetch.close();
    }
    if (retryOnLoopback) return this.begin({ ...input, redirectUri: MCP_LOOPBACK_REDIRECT_URI });
    if (!authorizationUrl) {
      if (await provider.tokens()) {
        return { status: "already_connected" };
      }
      return { status: "authorization_not_requested" };
    }
    const session: OAuthSessionMaterial = { ...loaded.material, approvalCard: input.card };
    const sessionMaterial = await this.secrets.put(
      JSON.stringify(session),
      {
        operationId: "mcp.oauth.session",
        traceId: "mcp.oauth.session",
        spaceId: input.spaceId,
        userId: input.userId,
        botId: "mcp",
        signal: new AbortController().signal,
      },
      { recordId: sessionId, ephemeral: true },
    );
    await this.prisma.mcpOAuthSession.create({
      data: {
        id: sessionId,
        serverId: server.id,
        spaceId: input.spaceId,
        userId: input.userId,
        endpoint: target,
        redirectUri,
        oauthCiphertext: sessionMaterial.ciphertext,
        botId: input.botId ?? null,
      },
    });
    const expiry = setTimeout(() => {
      this.pending.delete(sessionId);
      void this.prisma.mcpOAuthSession
        .deleteMany({ where: { id: sessionId } })
        .catch(() => undefined);
    }, PENDING_TTL_MS);
    expiry.unref?.();
    this.pending.set(sessionId, {
      serverId: server.id,
      spaceId: input.spaceId,
      userId: input.userId,
      endpoint: target,
      stdio: !server.endpoint,
      generation: loaded.material.oauthGeneration ?? 0,
      provider,
      botId: input.botId ?? null,
      card: input.card,
      createdAt: Date.now(),
      expiry,
    });
    return {
      status: "authorization_required",
      sessionId,
      authorizationUrl: authorizationUrl.toString(),
    };
  }

  async complete(input: {
    sessionId: string;
    code: string;
    state: string;
    spaceId: string;
    userId: string;
    /** Refuses a server the caller may no longer sign in, before the code is spent. */
    checkServer?: (serverId: string) => Promise<void>;
    /** Allows the server in the transaction that records the sign-in, so a failed one allows nothing. */
    allowServer?: (tx: Prisma.TransactionClient, serverId: string) => Promise<void>;
  }): Promise<{ serverId: string; revision: number; botId: string | null; card?: McpOAuthCard }> {
    await this.sweepExpiredPending();
    if (input.state !== input.sessionId) {
      throw new McpOAuthRefusedError(SESSION_INVALID);
    }
    let pending = this.pending.get(input.sessionId);
    if (pending && (pending.spaceId !== input.spaceId || pending.userId !== input.userId)) {
      pending = undefined;
    }
    if (!pending) {
      const session = await this.prisma.mcpOAuthSession.findFirst({
        where: {
          id: input.sessionId,
          spaceId: input.spaceId,
          userId: input.userId,
          createdAt: { gte: new Date(Date.now() - PENDING_TTL_MS) },
        },
      });
      if (!session) throw new McpOAuthRefusedError(SESSION_INVALID);
      const server = await this.prisma.mcpServer.findFirst({
        where: {
          id: session.serverId,
          ...mcpServerIn(input),
          enabled: true,
        },
      });
      if (!server) throw new McpOAuthRefusedError(SESSION_INVALID);
      const context = { spaceId: input.spaceId, userId: input.userId };
      const { approvalCard, ...material } = await this.read(session.oauthCiphertext, session.id);
      const loaded = {
        material,
        ...(server.secretId ? { secretId: server.secretId } : {}),
      };
      // A stdio sign-in began at its authorization server; one that began anywhere else began
      // at a remote URL the server has since left for stdio.
      const issuer =
        loaded.material.oauthClient?.authorization_server ??
        loaded.material.oauth?.discoveryState?.authorizationServerUrl;
      const startedAtIssuer = Boolean(
        issuer &&
          URL.canParse(issuer) &&
          URL.canParse(session.endpoint) &&
          new URL(issuer).href === new URL(session.endpoint).href,
      );
      if (!server.endpoint && !startedAtIssuer) throw new McpOAuthRefusedError(SESSION_INVALID);
      pending = {
        serverId: server.id,
        spaceId: input.spaceId,
        userId: input.userId,
        endpoint: session.endpoint,
        stdio: !server.endpoint,
        generation: loaded.material.oauthGeneration ?? 0,
        // Its writes are held to the endpoint this sign-in began at, so a server moved since
        // never stores the old endpoint's grant.
        provider: this.createProvider(
          server.endpoint === null ? server : { ...server, endpoint: session.endpoint },
          context,
          loaded,
          {
            redirectUri: session.redirectUri,
            state: session.id,
            defaultClients: await this.defaultClients.load(),
            deferPersist: "pre-grant",
          },
        ),
        botId: session.botId,
        card: approvalCard,
        createdAt: session.createdAt.getTime(),
        expiry: undefined,
      };
    }
    await input.checkServer?.(pending.serverId);
    // Consume the session up front so a failed token exchange cannot be
    // retried with a replayed code; the user starts a fresh flow instead.
    this.pending.delete(input.sessionId);
    if (pending.expiry) clearTimeout(pending.expiry);
    const consumed = await this.prisma.mcpOAuthSession.deleteMany({
      where: {
        id: input.sessionId,
        spaceId: input.spaceId,
        userId: input.userId,
      },
    });
    if (consumed.count !== 1) throw new McpOAuthRefusedError(SESSION_INVALID);
    // The exchange sends the client secret: check it against the binding stored now, not
    // the one this flow started with, in case an overlapping flow bound the client first.
    const current = await this.prisma.mcpServer.findFirst({
      where: { id: pending.serverId, ...mcpServerIn(input) },
      select: { id: true, endpoint: true, secretId: true },
    });
    if (!current) throw new McpOAuthRefusedError(SESSION_INVALID);
    const stored = await this.loadMaterial(current, input);
    pending.provider.adoptClientBinding(stored.material.oauthClient);
    pending.provider.prepareForCompletion(
      shouldDeferPreGrantOnComplete(stored.material, pending.provider.sessionClientInformation),
    );
    const networkFetch = oauthFetch(
      pending.endpoint,
      this.network,
      // Static headers only reach the server's own origin, so not the one a server moved from.
      {
        headers: tokenRequestHeaders(stored.material, current.endpoint === pending.endpoint),
        oauth: { clientInformation: pending.provider.clientInformation() },
      },
      this.allowPrivateEndpoint,
      this.defaultClientSecrets(),
    );
    try {
      if (pending.stdio)
        await authorizeAtIssuer(pending.provider, pending.endpoint, networkFetch.fetch, input.code);
      else {
        const transport = new StreamableHTTPClientTransport(new URL(pending.endpoint), {
          authProvider: pending.provider,
          fetch: networkFetch.fetch,
        });
        try {
          await transport.finishAuth(input.code);
        } finally {
          await transport.close().catch(() => undefined);
        }
      }
    } catch (error) {
      throw networkFetch.publicError(error, "Could not complete MCP OAuth");
    } finally {
      await networkFetch.close();
    }
    const tokens = await pending.provider.tokens();
    // A disconnect raised the stored generation after this sign-in began, so its tokens
    // cannot connect the server; reject the completion instead of reporting it, however
    // the exchange itself went. So is an endpoint edit since. The revision is bumped under
    // the same lock, so runtime sessions rebuild and a later edit keeps its newer revision.
    // The secret read can be a remote call, so the lock gets refresh's limits, not the
    // default transaction timeout.
    const { revision } = await withRefreshLock(
      this.prisma,
      async (tx) => {
        // Policy first: a policy save can wait on a server edit that waits for the material lock.
        await input.allowServer?.(tx, pending.serverId);
        await lockMcpOAuthMaterial(tx, pending.serverId);
      },
      async (tx) => {
        const endpoint = pending.stdio ? null : pending.endpoint;
        const snapshot = await snapshotMaterial(tx, pending.serverId, input, endpoint);
        const material = snapshot.secret
          ? await this.read(snapshot.secret.ciphertext, snapshot.secret.id)
          : {};
        if ((material.oauthGeneration ?? 0) !== pending.generation)
          throw new McpOAuthRefusedError(SESSION_INVALID);
        if (!tokens) throw new McpOAuthRefusedError("MCP OAuth authorization failed");
        return tx.mcpServer.update({
          where: { id: pending.serverId },
          data: { revision: { increment: 1 } },
        });
      },
    );
    return { serverId: pending.serverId, revision, botId: pending.botId, card: pending.card };
  }

  private async sweepExpiredPending(): Promise<void> {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [sessionId, pending] of this.pending) {
      if (pending.createdAt < cutoff) {
        this.discardPending(sessionId, pending);
      }
    }
    await runAsSystem("expire abandoned MCP sign-ins in every Space", () =>
      this.prisma.mcpOAuthSession.deleteMany({ where: { createdAt: { lt: new Date(cutoff) } } }),
    );
  }

  private discardPending(sessionId: string, pending: Pending): void {
    if (pending.expiry) clearTimeout(pending.expiry);
    this.pending.delete(sessionId);
  }

  /** Returns the revision the disconnect committed, or undefined when the server is not found. */
  async disconnect(input: {
    serverId: string;
    spaceId: string;
    userId: string;
  }): Promise<number | undefined> {
    // End this actor's pending sign-ins for the server too, so a callback that lands after
    // the disconnect cannot finish an authorization the user called off.
    for (const [sessionId, pending] of this.pending) {
      if (
        pending.serverId === input.serverId &&
        pending.spaceId === input.spaceId &&
        pending.userId === input.userId
      )
        this.discardPending(sessionId, pending);
    }
    await this.prisma.mcpOAuthSession.deleteMany({
      where: { serverId: input.serverId, spaceId: input.spaceId, userId: input.userId },
    });
    const server = await this.prisma.mcpServer.findFirst({
      where: { id: input.serverId, ...mcpServerIn(input) },
    });
    if (!server) return undefined;
    // With no stored credential the generation is still raised, so a first authorization
    // still in flight cannot connect the server after the disconnect.
    const row = server.secretId
      ? await this.prisma.secret.findFirst({
          where: { id: server.secretId, ...serverSecretIn(input) },
        })
      : null;
    const material = row ? await this.read(row.ciphertext, row.id) : {};
    delete material.oauth;
    // The generation is raised from the stored value inside each retry of the write, so
    // this disconnect ends every flow still in flight, including one that began after an
    // earlier disconnect committed.
    let revision: number | undefined;
    await this.replaceMaterial(server.id, material, input, {
      incrementRevision: true,
      raiseGeneration: true,
      onCommitted: (committed) => {
        revision = committed;
      },
    });
    return revision;
  }

  private async loadMaterial(
    server: ServerRef,
    context: ActorRef,
  ): Promise<{ material: OAuthMaterial; secretId?: string }> {
    if (!server.secretId) return { material: {} };
    const row = await this.prisma.secret.findFirst({
      where: { id: server.secretId, ...serverSecretIn(context) },
    });
    return row
      ? { material: await this.read(row.ciphertext, row.id), secretId: row.id }
      : { material: {} };
  }

  private createProvider(
    server: ServerRef,
    context: ActorRef,
    loaded: { material: OAuthMaterial; secretId?: string },
    options: ProviderOptions = {},
  ): StoredMcpOAuthProvider {
    const endpoint = server.endpoint;
    // A stdio server has no endpoint; its refresh goes to the client's authorization server.
    const target = endpoint ?? loaded.material.oauthClient?.authorization_server;
    return new StoredMcpOAuthProvider(
      server.id,
      loaded.material,
      (material, storedGrantKey) =>
        runAsTenant(context, () =>
          this.replaceMaterial(server.id, material, context, {
            expectedEndpoint: endpoint,
            onPersisted: options.onPersisted,
            storedGrantKey,
          }),
        ),
      {
        // The refresh writes its secret inside the lock transaction, so the change
        // notification waits for that pooled connection to come back.
        ...(target && {
          refresh: (held: string) =>
            runAsTenant(context, () =>
              holdSecretNotifications(() =>
                this.refreshGrant(server.id, endpoint, target, context, held, options.onPersisted),
              ),
            ),
        }),
        allowPrivateEndpoint: this.allowPrivateEndpoint,
        mcpEndpoint: endpoint,
        ...options,
      },
    );
  }

  /**
   * Authorization servers rotate refresh tokens for public clients, so a
   * refresh token works once. The API and worker each hold their own copy of
   * the grant: the refresh runs under the server's credential lock against the
   * stored grant, and a process whose copy is stale adopts the stored one
   * instead of spending a token another process already rotated.
   */
  private async refreshGrant(
    serverId: string,
    endpoint: string | null,
    target: string,
    context: ActorRef,
    held: string,
    onPersisted?: ProviderOptions["onPersisted"],
  ): Promise<TokenGrant> {
    // Resolve the defaults before taking a connection for the lock.
    const defaultClients = await this.defaultClients.load();
    let network: ReturnType<typeof oauthFetch> | undefined;
    let stored: { id: string; ciphertext: string } | undefined;
    let rotated: { material: OAuthMaterial; grant: TokenGrant; spent: string | null } | undefined;
    try {
      const result = await persistPreparedSecret(
        this.prisma,
        this.secrets,
        undefined,
        () =>
          withRefreshLock(
            this.prisma,
            (tx) => lockMcpOAuthMaterial(tx, serverId),
            async (tx) => {
              const snapshot = await snapshotMaterial(tx, serverId, context, endpoint);
              const material = snapshot.secret
                ? await this.read(snapshot.secret.ciphertext, snapshot.secret.id)
                : {};
              const oauth = material.oauth;
              const current = oauth?.tokens?.refresh_token;
              if (!oauth || !current || (current !== held && !accessTokenExpired(oauth)))
                return {
                  grant: { tokens: oauth?.tokens, obtainedAt: oauth?.obtainedAt },
                  record: snapshot.secret
                    ? { id: snapshot.secret.id, ref: snapshot.secret.ciphertext, material }
                    : undefined,
                };
              // Headers saved since this process loaded its copy are in the locked one.
              network = oauthFetch(
                target,
                this.network,
                { headers: tokenRequestHeaders(material, Boolean(endpoint)) },
                this.allowPrivateEndpoint,
                this.defaultClientSecrets(),
              );
              let grant: TokenGrant;
              try {
                grant = {
                  tokens: await requestRefresh(
                    material,
                    current,
                    network.fetch,
                    this.allowPrivateEndpoint,
                    defaultClients,
                    endpoint,
                    this.defaultClients.intact(),
                  ),
                };
                grant.obtainedAt = Date.now();
              } catch (error) {
                // Under the lock `current` is the stored token, so a rejection
                // means the grant is revoked, not rotated by another process.
                if (!(error instanceof InvalidGrantError)) throw error;
                grant = {};
              }
              const spent = grantKey(oauth.tokens);
              applyGrant(oauth, grant);
              if (grant.tokens) rotated = { material, grant, spent };
              stored = await this.putMaterial(material, context);
              if (!(await commitMaterial(tx, serverId, context, snapshot, stored)))
                throw new Error("MCP credentials changed during refresh; retry");
              return { grant, record: { id: stored.id, ref: stored.ciphertext, material } };
            },
          ),
        (result) => {
          if (result.record) onPersisted?.(result.record);
        },
      );
      return result.grant;
    } catch (error) {
      // The write can have committed with its reply lost, so the row decides, not this error.
      if (stored) await this.discardUnsaved(stored);
      if (isCredentialRefusal(error) || !rotated) throw error;
      // The authorization server already rotated the grant, so the stored one is spent.
      // Store the new one over the grant it replaced; a login or disconnect that landed
      // meanwhile wins. On a transient failure, keep observed state or the issued grant.
      getLogger().warn("MCP OAuth refresh commit failed; storing the rotated grant again");
      let observed: TokenGrant | undefined;
      try {
        const kept = await this.replaceMaterial(serverId, rotated.material, context, {
          expectedEndpoint: endpoint,
          onPersisted,
          storedGrantKey: rotated.spent,
          replaceCleared: true,
          onKept: (grant) => {
            observed = grant;
          },
        });
        return kept ?? rotated.grant;
      } catch (fallbackError) {
        if (isCredentialRefusal(fallbackError)) throw fallbackError;
        return observed ?? rotated.grant;
      }
    } finally {
      await network?.close();
    }
  }

  /** Deletes a store entry the refresh wrote, unless the row it was written for holds it. */
  private async discardUnsaved(stored: { id: string; ciphertext: string }): Promise<void> {
    const cleanup: SecretCleanup = {
      kind: "secret_row",
      recordId: stored.id,
      ref: stored.ciphertext,
    };
    const deps = { prisma: this.prisma, secrets: this.secrets };
    if (this.cleanupJobs) await cleanUpUnsavedSecret({ ...deps, jobs: this.cleanupJobs }, cleanup);
    else await bestEffort("delete an unsaved MCP credential", attemptSecretCleanup(deps, cleanup));
  }

  private async replaceMaterial(
    serverId: string,
    material: OAuthMaterial,
    context: ActorRef,
    options: {
      incrementRevision?: boolean;
      expectedEndpoint?: string | null;
      onPersisted?: ProviderOptions["onPersisted"];
      storedGrantKey?: string | null;
      replaceCleared?: boolean;
      /** Raise the stored authorization generation from the value each retry re-reads. */
      raiseGeneration?: boolean;
      onKept?: (grant: TokenGrant) => void;
      onCommitted?: (revision: number) => void;
    } = {},
  ): Promise<TokenGrant | undefined> {
    // Take a DB-only snapshot, then do provider I/O with no transaction open.
    // Recheck both the pointer and ciphertext under the existing advisory lock.
    for (let attempt = 0; attempt < 5; attempt++) {
      const snapshot = await this.prisma.$transaction((tx) =>
        snapshotMaterial(tx, serverId, context, options.expectedEndpoint),
      );
      const nextMaterial = snapshot.secret
        ? await this.read(snapshot.secret.ciphertext, snapshot.secret.id)
        : {};
      const storedOAuth = nextMaterial.oauth;
      let kept: TokenGrant | undefined;
      if (material.oauth) {
        // OAuth state belongs to the client that obtained it; a client changed in
        // settings meanwhile has already dropped the grant this write carries.
        if (!sameOAuthClient(material.oauthClient, nextMaterial.oauthClient))
          throw new McpCredentialRefusedError(
            "MCP OAuth client changed during authorization; reconnect this server",
          );
        // Overlapping flows may have bound the same unbound client to different servers;
        // the first binding saved wins and any other flow's state is refused.
        if (conflictsWithBinding(nextMaterial.oauthClient, material))
          throw new McpOAuthServerMismatchError();
        // A disconnect discarded the stored state and raised its generation; a write from
        // that earlier flow, issued tokens included, must not bring the grant back.
        const superseded = (material.oauthGeneration ?? 0) !== (nextMaterial.oauthGeneration ?? 0);
        const bound = material.oauthClient?.authorization_server;
        // A superseded write keeps the stored client exactly as stored: a first-use
        // binding belongs to an authorization the user ended.
        if (
          !superseded &&
          nextMaterial.oauthClient &&
          bound &&
          !nextMaterial.oauthClient.authorization_server
        )
          nextMaterial.oauthClient = { ...nextMaterial.oauthClient, authorization_server: bound };
        nextMaterial.oauth = structuredClone(material.oauth);
        // A process that spent the rotated-away token meanwhile cleared the grant this write renews.
        const staleClear = options.replaceCleared && storedOAuth && !storedOAuth.tokens;
        if (
          superseded ||
          (options.storedGrantKey !== undefined &&
            grantKey(storedOAuth?.tokens) !== options.storedGrantKey &&
            !staleClear)
        ) {
          // Another process rotated or replaced the grant; never overwrite it with an older one.
          // A disconnect removed the state altogether, and this write must not bring it back.
          kept = { tokens: storedOAuth?.tokens, obtainedAt: storedOAuth?.obtainedAt };
          options.onKept?.(kept);
          if (superseded && storedOAuth) {
            // The stored state belongs to a newer authorization, so keep it whole: its client
            // and discovery too, not just its grant, or a later refresh pairs one flow's
            // tokens with another's client.
            nextMaterial.oauth = structuredClone(storedOAuth);
          } else if (storedOAuth) applyGrant(nextMaterial.oauth, kept);
          else delete nextMaterial.oauth;
        }
      } else delete nextMaterial.oauth;
      if (options.raiseGeneration) {
        // Raised from what this attempt re-read, so a disconnect that commits after another
        // one still ends flows that began after the earlier disconnect.
        nextMaterial.oauthGeneration = (nextMaterial.oauthGeneration ?? 0) + 1;
      } else {
        // Never lower the stored generation, so a superseded flow cannot undo a disconnect.
        nextMaterial.oauthGeneration =
          Math.max(material.oauthGeneration ?? 0, nextMaterial.oauthGeneration ?? 0) || undefined;
      }
      const hasMaterial = hasCredential(nextMaterial) || Boolean(nextMaterial.oauthGeneration);
      const stored = hasMaterial ? await this.putMaterial(nextMaterial, context) : undefined;
      const committed = await persistPreparedSecret(
        this.prisma,
        this.secrets,
        stored,
        () =>
          this.prisma.$transaction(async (tx) => {
            await lockMcpOAuthMaterial(tx, serverId);
            return commitMaterial(
              tx,
              serverId,
              context,
              snapshot,
              stored,
              options.incrementRevision,
            );
          }),
        (committed) => {
          if (!committed) return;
          options.onPersisted?.(
            stored
              ? {
                  id: stored.id,
                  ref: stored.ciphertext,
                  material: nextMaterial,
                }
              : undefined,
          );
        },
      );
      if (committed) {
        options.onCommitted?.(committed.revision);
        return kept;
      }
    }
    throw new McpCredentialRefusedError("MCP credentials changed during authorization; retry");
  }

  private putMaterial(
    material: OAuthMaterial,
    context: ActorRef,
  ): Promise<{ id: string; ciphertext: string }> {
    return this.secrets.put(JSON.stringify(material), {
      operationId: "mcp.oauth.persist",
      traceId: "mcp.oauth.persist",
      spaceId: context.spaceId,
      userId: context.userId,
      botId: "mcp",
      signal: new AbortController().signal,
    });
  }

  private async read(ciphertext: string, recordId: string): Promise<OAuthSessionMaterial> {
    try {
      const value = JSON.parse(await this.secrets.load(ciphertext, recordId));
      return value && typeof value === "object" ? (value as OAuthSessionMaterial) : {};
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError) throw error;
      return {};
    }
  }
}
