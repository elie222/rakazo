import { createHmac } from "node:crypto";
import type {
  AdapterContext,
  ConnectorCall,
  ConnectorCatalogItem,
  ConnectorEvent,
  ConnectorTool,
  ManagedConnectorProvider,
} from "@rakazo/adapter-kit";
import { readResponseWithin } from "@rakazo/core";
import { isVitestRuntime } from "@rakazo/core/node/test-runtime";
import { bestEffort, getLogger } from "@rakazo/logging";
import { catalogToolPrefix } from "../../../approvals/approval-effect.js";
import { accountIdentityFromResponse } from "../../../integrations/account-identity.js";
import {
  connectorAccountRoute,
  resolveAccountToolCall,
  scopeConnectorTools,
} from "../../../integrations/connector-accounts.js";
import { collectPages, filterCatalog } from "../../../integrations/connector-catalog.js";
import {
  combineSignals,
  redactConnectorPayload,
  sanitizeConnectorError,
} from "../../../integrations/connector-safety.js";
import type { RemoteTransportDependencies } from "../../../mcp/remote-mcp.js";
import { callRemoteMcpTool, listRemoteMcpTools } from "../../../mcp/remote-mcp.js";
import {
  CATALOG_EXECUTE,
  catalogEntries,
  DIRECT_TOOL_LIMIT,
  executeLazyCatalogControl,
  isLazyCatalogControlRoute,
  lazyCatalogTools,
  resolveCatalogCall,
} from "../../../tools/lazy-tool-catalog.js";

const API_BASE = "https://api.pipedream.com";
const MCP_ENDPOINT = "https://remote.mcp.pipedream.net/v3";
const DIRECTORY_TTL_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
export const MAX_PIPEDREAM_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface PipedreamConnectorConfig {
  clientId: string;
  clientSecret: string;
  projectId: string;
  environment: "development" | "production";
  identitySecret: string;
}

export interface PipedreamEnvironmentValues {
  pipedreamClientId?: string;
  pipedreamClientSecret?: string;
  pipedreamProjectId?: string;
  pipedreamEnvironment?: string;
  encryptionKey: string;
}

export function pipedreamConfigFromEnv(
  values: PipedreamEnvironmentValues,
): PipedreamConnectorConfig {
  return {
    clientId: values.pipedreamClientId ?? "",
    clientSecret: values.pipedreamClientSecret ?? "",
    projectId: values.pipedreamProjectId ?? "",
    environment: values.pipedreamEnvironment === "production" ? "production" : "development",
    identitySecret: values.encryptionKey,
  };
}

export type PipedreamConnectorDependencies = RemoteTransportDependencies;

type PipedreamApp = {
  id: string;
  name_slug: string;
  name: string;
  description?: unknown;
  img_src?: string;
};

type ApprovedAccount = { id: string; label: string; connectionId: string; organizationId?: string };

type PipedreamAccount = {
  id: string;
  healthy?: boolean;
  dead?: boolean;
  app?: PipedreamApp;
};

export function isPipedreamEnabled(config: Partial<PipedreamConnectorConfig>): boolean {
  return Boolean(
    config.clientId &&
      config.clientSecret &&
      config.projectId &&
      config.environment &&
      config.identitySecret &&
      !isVitestRuntime(),
  );
}

function securePipedreamConnectUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Pipedream did not return a secure HTTPS connect URL");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Pipedream did not return a secure HTTPS connect URL");
  }
  return url;
}

class PipedreamHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class PipedreamConnector implements ManagedConnectorProvider {
  private accessToken?: { value: string; expiresAt: number };
  private accessTokenRequest?: Promise<string>;
  private directory?: { value: PipedreamApp[]; expiresAt: number };
  private directoryRequest?: Promise<PipedreamApp[]>;

  constructor(
    private readonly config: PipedreamConnectorConfig,
    private readonly dependencies: PipedreamConnectorDependencies = {},
  ) {}

  describe() {
    return {
      id: "pipedream",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { discover: true, oauth: true, secretsBrokered: true },
    };
  }

  async catalog(context: AdapterContext, query?: string): Promise<ConnectorCatalogItem[]> {
    const [apps, connected] = await Promise.all([
      this.apps(),
      this.listConnectedExternalIds(context),
    ]);
    const connectedSet = new Set(connected);
    return filterCatalog(
      apps.map((app) => ({
        connectorId: "pipedream",
        slug: app.name_slug,
        name: app.name,
        ...(typeof app.description === "string" && app.description
          ? { description: app.description }
          : {}),
        logo: app.img_src ?? null,
        connected: connectedSet.has(app.name_slug),
        noAuth: false,
      })),
      query ?? "",
    );
  }

  /**
   * True when no approved account for the app is still live, each checked in its own scope. A
   * scope whose list cannot be read makes the answer unknown unless another scope has one.
   */
  async needsReconnect(context: AdapterContext, externalId: string): Promise<boolean> {
    const scopes = new Map<string | undefined, Set<string>>();
    for (const account of approvedAccounts(context, externalId)) {
      const refs = scopes.get(account.organizationId) ?? new Set<string>();
      scopes.set(account.organizationId, refs.add(account.id));
    }
    let failure: unknown;
    const live = await Promise.any(
      [...scopes].map(async ([organizationId, refs]) => {
        const listed = await this.accounts({ ...context, organizationId }, externalId).catch(
          (error: unknown) => {
            failure ??= error;
            throw error;
          },
        );
        if (!listed.some((account) => refs.has(account.id) && isLiveAccount(account)))
          throw new Error("No live approved account.");
      }),
    ).then(
      () => true,
      () => false,
    );
    if (live) return false;
    if (failure) throw failure;
    return true;
  }

  async warmDirectory(): Promise<void> {
    await this.apps();
  }

  async listConnectedRefs(context: AdapterContext): Promise<string[] | undefined> {
    if (!context.organizationId) return undefined;
    return (await this.accounts(context))
      .filter((account) => account.healthy !== false && account.dead !== true)
      .map((account) => account.id);
  }

  async listConnectedExternalIds(context: AdapterContext): Promise<string[]> {
    const accounts = await this.accounts(context);
    return [
      ...new Set(
        accounts
          .filter((account) => account.healthy !== false && account.dead !== true)
          .map((account) => account.app?.name_slug)
          .filter((slug): slug is string => Boolean(slug)),
      ),
    ];
  }

  private async allTools(context: AdapterContext, catalogApp?: string): Promise<ConnectorTool[]> {
    const apps =
      context.connectedConnections
        ?.filter(
          (connection) =>
            connection.connectorId === "pipedream" &&
            (catalogApp === undefined || connection.externalId === catalogApp),
        )
        .map((connection) => connection.externalId) ?? [];
    if (apps.length === 0) return [];
    const token = await this.token();
    const groups = await Promise.all(
      [...new Set(apps)].map(async (app) => {
        try {
          const accounts = approvedAccounts(context, app);
          const results = await Promise.allSettled(
            accounts.map(async (account) => {
              const tools = await listRemoteMcpTools({
                endpoint: MCP_ENDPOINT,
                headers: this.mcpHeaders(
                  { ...context, organizationId: account.organizationId },
                  app,
                  account.id,
                  token,
                ),
                signal: context.signal,
                fetch: this.dependencies.fetch,
                resolveHostname: this.dependencies.resolveHostname,
              });
              const connection = {
                id: account.connectionId,
                connectorId: "pipedream",
                externalId: app,
                displayName: account.label,
                providerRef: account.id,
              };
              return catalogApp === undefined
                ? scopeConnectorTools(tools, connection)
                : tools.map((tool) => ({
                    ...tool,
                    route: connectorAccountRoute(tool, connection),
                  }));
            }),
          );
          if (catalogApp !== undefined) {
            context.signal.throwIfAborted();
            const first = results[0];
            if (
              first?.status === "rejected" &&
              results.every((result) => result.status === "rejected")
            ) {
              throw first.reason;
            }
          }
          return results.flatMap((result, index) => {
            if (result.status === "fulfilled") return result.value;
            getLogger().error(
              "pipedream account discovery failed",
              sanitizeConnectorError(result.reason, [token]),
              { "connector.app": app, "connection.id": accounts[index]?.connectionId },
            );
            return [];
          });
        } catch (error) {
          if (catalogApp !== undefined) throw new Error(sanitizeConnectorError(error, [token]));
          // A single unavailable app must not hide tools from other connections.
          getLogger().error(
            `pipedream discovery failed for app ${app}:`,
            sanitizeConnectorError(error),
          );
          return [];
        }
      }),
    );
    return groups.flat();
  }

  async listAppTools(context: AdapterContext, externalId: string): Promise<ConnectorTool[]> {
    return this.allTools(context, externalId);
  }

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const tools = await this.allTools(context);
    if (tools.length <= DIRECT_TOOL_LIMIT) return tools;
    return lazyCatalogTools(
      catalogToolPrefix("pipedream"),
      "pipedream",
      "app",
      catalogEntries(tools),
    );
  }

  async resolveCall(
    call: ConnectorCall,
    context: AdapterContext,
  ): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
    if (!call.route) return resolveAccountToolCall(call, await this.allTools(context));
    // Wrappers have no resourceId; real tools always do.
    if (call.route?.resourceId || call.route?.toolName !== CATALOG_EXECUTE) return undefined;
    return resolveCatalogCall(call, catalogEntries(await this.allTools(context)));
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    if (isLazyCatalogControlRoute(call.route)) {
      try {
        yield* executeLazyCatalogControl(
          call,
          catalogEntries(await this.allTools(context)),
          (resolved) => this.execute(resolved, context),
        );
      } catch (error) {
        yield { type: "error", message: sanitizeConnectorError(error) };
      }
      return;
    }
    const app = call.route?.resourceId;
    if (!app) {
      yield { type: "error", message: "Pipedream app route is missing" };
      return;
    }
    let token: string | undefined;
    let account: ApprovedAccount | undefined;
    // Only on a failed call: a selected account the provider no longer lists as live needs a sign-in.
    const reconnect = async (selected: ApprovedAccount) => {
      const listed = await bestEffort(
        "check pipedream account",
        this.accounts({ ...context, organizationId: selected.organizationId }, app),
      );
      const live = listed?.some((item) => item.id === selected.id && isLiveAccount(item));
      return listed && !live ? { reconnect: app } : {};
    };
    try {
      const accounts = approvedAccounts(context, app);
      const selected = call.route?.connectionId ?? call.connectionId;
      account = selected
        ? accounts.find(({ connectionId }) => connectionId === selected)
        : accounts.length === 1
          ? accounts[0]
          : undefined;
      if (
        !account ||
        (call.route?.resourceRevision !== undefined && call.route.resourceRevision !== account.id)
      ) {
        yield {
          type: "error",
          message:
            accounts.length === 0
              ? `No connected ${app} account can be identified. Reconnect ${app}.`
              : "The selected connected account is unavailable. Reload the account's tools.",
          ...(accounts.length === 0 ? { reconnect: app } : {}),
        };
        return;
      }
      token = await this.token();
      const result = await callRemoteMcpTool(
        {
          endpoint: MCP_ENDPOINT,
          headers: this.mcpHeaders(
            { ...context, organizationId: account.organizationId },
            app,
            account.id,
            token,
          ),
          signal: context.signal,
          fetch: this.dependencies.fetch,
          resolveHostname: this.dependencies.resolveHostname,
        },
        call.route?.toolName ?? call.tool,
        call.args,
      );
      const failed = (result as { isError?: unknown } | null)?.isError === true;
      yield {
        type: "result",
        data: redactConnectorPayload(result, [token, this.config.clientSecret]),
        ...(failed ? await reconnect(account) : {}),
      };
    } catch (error) {
      yield {
        type: "error",
        message: sanitizeConnectorError(
          error,
          [token, this.config.clientSecret].filter((value): value is string => Boolean(value)),
        ),
        ...(account ? await reconnect(account) : {}),
      };
    }
  }

  readonly legacySignInLifetimeMs = 4 * 60 * 60 * 1_000;

  async listAccountsBeforeSignIn(slug: string, context: AdapterContext): Promise<string[]> {
    return (await this.accounts(context))
      .filter((account) => account.app?.name_slug?.toLowerCase() === slug.toLowerCase())
      .map((account) => account.id);
  }

  async begin(
    request: { provider: string; redirectUrl: string },
    context: AdapterContext,
  ): Promise<{ authorizationUrl: string | null; state: string; expiresAt?: string }> {
    const response = await this.request<{ connect_link_url: string; expires_at: string }>(
      `/v1/connect/${encodeURIComponent(this.config.projectId)}/tokens`,
      {
        method: "POST",
        body: JSON.stringify({
          external_user_id: this.externalUserId(context),
          success_redirect_uri: request.redirectUrl,
          error_redirect_uri: request.redirectUrl,
          scope: "connect:accounts:read connect:accounts:write",
          ...(context.organizationId ? { expires_in: 600, app_id: request.provider } : {}),
        }),
      },
      context.signal,
    );
    const url = securePipedreamConnectUrl(response.connect_link_url);
    url.searchParams.set("app", request.provider);
    return {
      authorizationUrl: url.toString(),
      state: request.provider,
      ...(context.organizationId && { expiresAt: response.expires_at }),
    };
  }

  async complete(request: { state: string }): Promise<{ connectionRef: string }> {
    return { connectionRef: request.state };
  }

  /**
   * Prefer a concrete Pipedream account id over the app slug so multi-account
   * revoke can target one authorization. spaceId is required for the hashed
   * external user id Pipedream uses to scope accounts.
   */
  async resolveConnectedAccountId(
    userId: string,
    slug: string,
    currentRef: string | null | undefined,
    excludeIds: string[] = [],
    spaceId?: string,
    organizationId?: string,
  ): Promise<string | undefined> {
    const excluded = new Set(excludeIds.filter(Boolean));
    const current = currentRef?.trim() || undefined;
    if (!spaceId) {
      return current && current !== slug && !excluded.has(current) ? current : undefined;
    }
    // Concrete account ids are already authoritative; do not reassign them.
    if (current && current !== slug) {
      return excluded.has(current) ? undefined : current;
    }
    const context = {
      userId,
      spaceId,
      organizationId,
      signal: AbortSignal.timeout(30_000),
    } as AdapterContext;
    const accounts = await this.accounts(context, slug);
    const ids = accounts
      .filter((account) => account.healthy !== false && account.dead !== true)
      .map((account) => account.id)
      .filter(Boolean);
    const available = ids.filter((id) => !excluded.has(id));
    return available.length === 1 ? available[0] : undefined;
  }

  async connectedAccountIdentity(slug: string, ref: string, context: AdapterContext) {
    if (slug.trim().toLowerCase() !== "gmail") return undefined;
    const endpoint = Buffer.from("https://gmail.googleapis.com/gmail/v1/users/me/profile").toString(
      "base64url",
    );
    const query = new URLSearchParams({
      external_user_id: this.externalUserId(context),
      account_id: ref,
    });
    try {
      const profile = await this.request<unknown>(
        `/v1/connect/${encodeURIComponent(this.config.projectId)}/proxy/${endpoint}?${query}`,
        {},
        context.signal,
      );
      const address =
        profile && typeof profile === "object" && "emailAddress" in profile
          ? profile.emailAddress
          : undefined;
      return accountIdentityFromResponse(200, address);
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof PipedreamHttpError) return accountIdentityFromResponse(error.status);
      throw new Error(sanitizeConnectorError(error, [this.config.clientSecret]));
    }
  }

  async connectionReady(context: AdapterContext, externalId: string): Promise<boolean> {
    const accounts = await this.accounts(context, externalId);
    return accounts.some(
      (account) =>
        account.app?.name_slug === externalId && account.healthy !== false && account.dead !== true,
    );
  }

  async revoke(externalId: string, context: AdapterContext): Promise<void> {
    let accounts: PipedreamAccount[];
    try {
      accounts = await this.accounts(context);
    } catch (error) {
      // Listing failed before any DELETE — mark so callers can restore local retry state.
      if (error && typeof error === "object") {
        (error as { remoteRevokePreDelete?: boolean }).remoteRevokePreDelete = true;
      }
      throw error;
    }
    const targets = accounts.filter(
      (account) => account.id === externalId || account.app?.name_slug === externalId,
    );
    await Promise.all(
      targets.map((account) =>
        this.request(
          `/v1/connect/${encodeURIComponent(this.config.projectId)}/accounts/${encodeURIComponent(account.id)}`,
          { method: "DELETE" },
          context.signal,
        ),
      ),
    );
  }

  /**
   * Delete remote accounts for `slug` that no local row still references. Used when a
   * begin loses a race to revoke and only the app slug is available — never revoke by
   * slug alone, or every sibling authorization would be deleted.
   */
  async revokeUnreferencedAccounts(
    slug: string,
    keepAccountIds: string[],
    context: AdapterContext,
  ): Promise<void> {
    const keep = new Set(keepAccountIds.filter(Boolean));
    const accounts = await this.accounts(context, slug);
    const orphans = accounts.filter(
      (account) =>
        account.app?.name_slug === slug &&
        account.healthy !== false &&
        account.dead !== true &&
        !keep.has(account.id),
    );
    await Promise.all(
      orphans.map((account) =>
        this.request(
          `/v1/connect/${encodeURIComponent(this.config.projectId)}/accounts/${encodeURIComponent(account.id)}`,
          { method: "DELETE" },
          context.signal,
        ),
      ),
    );
  }

  /** Pipedream keys connected accounts by this stateless ID; changing it orphans them. */
  private externalUserId(context: AdapterContext): string {
    return `rkz_${createHmac("sha256", this.config.identitySecret)
      .update(
        context.organizationId
          ? `organization:${context.organizationId}`
          : `${context.spaceId}:${context.userId}`,
      )
      .digest("hex")}`;
  }

  private mcpHeaders(
    context: AdapterContext,
    app: string,
    accountId: string,
    accessToken: string,
  ): Record<string, string> {
    return {
      authorization: `Bearer ${accessToken}`,
      "x-pd-project-id": this.config.projectId,
      "x-pd-environment": this.config.environment,
      "x-pd-external-user-id": this.externalUserId(context),
      "x-pd-app-slug": app,
      "x-pd-account-id": accountId,
    };
  }

  private async apps(): Promise<PipedreamApp[]> {
    if (this.directory && this.directory.expiresAt > Date.now()) return this.directory.value;
    if (this.directoryRequest) return this.directoryRequest;
    this.directoryRequest = this.loadApps();
    try {
      return await this.directoryRequest;
    } finally {
      this.directoryRequest = undefined;
    }
  }

  private async loadApps(): Promise<PipedreamApp[]> {
    const apps: PipedreamApp[] = [];
    let after: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const query = new URLSearchParams({ limit: "100", has_actions: "true" });
      if (after) query.set("after", after);
      const response = await this.request<{
        data?: PipedreamApp[];
        page_info?: { end_cursor?: string };
      }>(`/v1/connect/apps?${query}`);
      apps.push(...(response.data ?? []));
      after = response.page_info?.end_cursor;
      if (!after || apps.length >= 5_000) break;
    }
    this.directory = { value: apps, expiresAt: Date.now() + DIRECTORY_TTL_MS };
    return apps;
  }

  private async accounts(context: AdapterContext, app?: string): Promise<PipedreamAccount[]> {
    return collectPages(async (after) => {
      const query = new URLSearchParams({
        external_user_id: this.externalUserId(context),
        limit: "100",
      });
      if (app) query.set("app", app);
      if (after) query.set("after", after);
      const response = await this.request<{
        data?: PipedreamAccount[];
        page_info?: { end_cursor?: string };
      }>(
        `/v1/connect/${encodeURIComponent(this.config.projectId)}/accounts?${query}`,
        {},
        context.signal,
      );
      return { items: response.data ?? [], cursor: response.page_info?.end_cursor };
    }, 20);
  }

  private async request<T = unknown>(
    path: string,
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const token = await this.token();
    const requestAbort = combineSignals(signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    const response = await (this.dependencies.fetch ?? globalThis.fetch)(`${API_BASE}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-pd-environment": this.config.environment,
        ...init.headers,
      },
      signal: requestAbort,
    });
    if (response.status === 401) this.accessToken = undefined;
    const body = await readPipedreamBody(response, requestAbort);
    if (!response.ok) {
      throw new PipedreamHttpError(
        response.status,
        sanitizeConnectorError(`Pipedream returned HTTP ${response.status}: ${body}`, [token]),
      );
    }
    return (body ? JSON.parse(body) : {}) as T;
  }

  private async token(): Promise<string> {
    if (this.accessToken && this.accessToken.expiresAt > Date.now() + 60_000) {
      return this.accessToken.value;
    }
    if (this.accessTokenRequest) return this.accessTokenRequest;
    this.accessTokenRequest = this.fetchToken();
    try {
      return await this.accessTokenRequest;
    } finally {
      this.accessTokenRequest = undefined;
    }
  }

  private async fetchToken(): Promise<string> {
    const requestAbort = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await (this.dependencies.fetch ?? globalThis.fetch)(
      `${API_BASE}/v1/oauth/token`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "client_credentials",
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          scope: "connect:*",
        }),
        signal: requestAbort,
      },
    );
    const text = await readPipedreamBody(response, requestAbort);
    const body = (response.ok && text ? JSON.parse(text) : {}) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
    };
    if (!response.ok || !body.access_token) {
      throw new Error(`Pipedream authentication failed: ${body.error ?? response.status}`);
    }
    this.accessToken = {
      value: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 3_600) * 1_000,
    };
    return body.access_token;
  }
}

function isLiveAccount(account: PipedreamAccount): boolean {
  return account.healthy !== false && account.dead !== true;
}

/**
 * The accounts this workspace approved for `app`, so Pipedream never picks one
 * itself. A row holding only the app slug cannot name its account and is skipped:
 * the run context omits revoked and pending rows, so it cannot tell which remote
 * account such a row stands for.
 */
function approvedAccounts(context: AdapterContext, app: string): ApprovedAccount[] {
  const approved = new Map<string, ApprovedAccount>();
  const slug = app.toLowerCase();
  for (const connection of context.connectedConnections ?? []) {
    // A saved slug may differ from the catalog's in case only, as everywhere else it is matched.
    if (connection.connectorId !== "pipedream" || connection.externalId.toLowerCase() !== slug)
      continue;
    const ref = connection.providerRef?.trim();
    if (ref && ref.toLowerCase() !== slug && !approved.has(ref)) {
      approved.set(ref, {
        id: ref,
        label: connection.displayName,
        connectionId: connection.id,
        organizationId: connection.organizationId,
      });
    }
  }
  return [...approved.values()];
}

async function readPipedreamBody(response: Response, signal: AbortSignal): Promise<string> {
  const bytes = await readResponseWithin(response, {
    maxBytes: MAX_PIPEDREAM_RESPONSE_BYTES,
    tooLargeMessage: "Pipedream response is too large.",
    signal,
  });
  return new TextDecoder().decode(bytes);
}
