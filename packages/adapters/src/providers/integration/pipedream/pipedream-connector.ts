import type {
  AdapterContext,
  ConnectorCatalogItem,
  ConnectorEvent,
  ConnectorTool,
  ManagedConnectorProvider,
} from "@rakazo/adapter-kit";
import { isVitestRuntime } from "@rakazo/core/node/test-runtime";
import { getLogger } from "@rakazo/logging";
import { accountIdentityFromResponse } from "../../../integrations/account-identity.js";
import type { AccountToolInvocation } from "../../../integrations/connector-accounts.js";
import {
  approvedAccounts,
  assertHttpsConnectUrl,
  connectorAccountRoute,
  connectorActorId,
  listForRemoteRevoke,
  ManagedConnectorBase,
  resolveSingleConnectedAccountId,
  scopeConnectorTools,
} from "../../../integrations/connector-accounts.js";
import { collectPages, filterCatalog } from "../../../integrations/connector-catalog.js";
import {
  classifyConnectorError,
  redactConnectorPayload,
  sanitizeConnectorError,
} from "../../../integrations/connector-safety.js";
import type { RemoteTransportDependencies } from "../../../mcp/remote-mcp.js";
import { callRemoteMcpTool, listRemoteMcpTools } from "../../../mcp/remote-mcp.js";
import { ProviderHttpError, providerHttpJson } from "../../../network/provider-http.js";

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

/** Pipedream publishes its apps' actions and their effect hints itself, not the apps' servers. */
export const PIPEDREAM_CONNECTOR_CAPABILITIES = {
  discover: true,
  oauth: true,
  secretsBrokered: true,
  vetsToolEffects: true,
};
class PipedreamHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export class PipedreamConnector extends ManagedConnectorBase {
  protected readonly connectorId = "pipedream";
  protected override readonly missingRouteMessage = "Pipedream app route is missing";
  private accessToken?: { value: string; expiresAt: number };
  private accessTokenRequest?: Promise<string>;
  private directory?: { value: PipedreamApp[]; expiresAt: number };
  private directoryRequest?: Promise<PipedreamApp[]>;

  constructor(
    private readonly config: PipedreamConnectorConfig,
    private readonly dependencies: PipedreamConnectorDependencies = {},
  ) {
    super();
  }

  describe() {
    return {
      id: "pipedream",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: PIPEDREAM_CONNECTOR_CAPABILITIES,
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
          const accounts = approvedAccounts(context, "pipedream", app);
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

  protected loadConnectedTools(context: AdapterContext): Promise<ConnectorTool[]> {
    return this.allTools(context);
  }

  protected async invokeAccountTool({
    app,
    account,
    toolName,
    args,
    accountContext,
  }: AccountToolInvocation): Promise<ConnectorEvent> {
    let token: string | undefined;
    try {
      token = await this.token();
      const result = await callRemoteMcpTool(
        {
          endpoint: MCP_ENDPOINT,
          headers: this.mcpHeaders(accountContext, app, account.id, token),
          signal: accountContext.signal,
          fetch: this.dependencies.fetch,
          resolveHostname: this.dependencies.resolveHostname,
        },
        toolName,
        args,
      );
      return {
        type: "result",
        data: redactConnectorPayload(result, [token, this.config.clientSecret]),
      };
    } catch (error) {
      return {
        type: "error",
        reason: classifyConnectorError(error),
        message: sanitizeConnectorError(
          error,
          [token, this.config.clientSecret].filter((value): value is string => Boolean(value)),
        ),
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
    const url = assertHttpsConnectUrl(response.connect_link_url, "Pipedream");
    url.searchParams.set("app", request.provider);
    return {
      authorizationUrl: url.toString(),
      state: request.provider,
      ...(context.organizationId && { expiresAt: response.expires_at }),
    };
  }

  /**
   * Prefer a concrete Pipedream account id over the app slug so multi-account
   * revoke can target one authorization. spaceId is required for the hashed
   * external user id Pipedream uses to scope accounts.
   */
  async resolveConnectedAccountId(
    ...args: Parameters<NonNullable<ManagedConnectorProvider["resolveConnectedAccountId"]>>
  ): Promise<string | undefined> {
    return resolveSingleConnectedAccountId(args, REQUEST_TIMEOUT_MS, async (context, slug) =>
      (await this.accounts(context, slug))
        .filter((account) => account.healthy !== false && account.dead !== true)
        .map((account) => account.id),
    );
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
    const accounts = await listForRemoteRevoke(() => this.accounts(context));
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

  private externalUserId(context: AdapterContext): string {
    return connectorActorId(this.config.identitySecret, context);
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
    try {
      return await providerHttpJson<T>({
        url: `${API_BASE}${path}`,
        method: init.method,
        bearerToken: token,
        headers: {
          "content-type": "application/json",
          "x-pd-environment": this.config.environment,
          ...init.headers,
        },
        rawBody: init.body,
        timeoutMs: REQUEST_TIMEOUT_MS,
        signal,
        maxBytes: MAX_PIPEDREAM_RESPONSE_BYTES,
        tooLargeMessage: "Pipedream response is too large.",
        readErrorBody: true,
        emptyValue: {} as T,
        onResponse: (response) => {
          if (response.status === 401) this.accessToken = undefined;
        },
        fetch: this.dependencies.fetch,
      });
    } catch (error) {
      if (error instanceof ProviderHttpError) {
        throw new PipedreamHttpError(
          error.status,
          sanitizeConnectorError(`Pipedream returned HTTP ${error.status}: ${error.bodyText}`, [
            token,
          ]),
        );
      }
      throw error;
    }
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
    let body: { access_token?: string; expires_in?: number; error?: string };
    try {
      body = await providerHttpJson<{
        access_token?: string;
        expires_in?: number;
        error?: string;
      }>({
        url: `${API_BASE}/v1/oauth/token`,
        method: "POST",
        body: {
          grant_type: "client_credentials",
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          scope: "connect:*",
        },
        timeoutMs: REQUEST_TIMEOUT_MS,
        maxBytes: MAX_PIPEDREAM_RESPONSE_BYTES,
        tooLargeMessage: "Pipedream response is too large.",
        readErrorBody: true,
        emptyValue: {},
        fetch: this.dependencies.fetch,
      });
    } catch (error) {
      if (error instanceof ProviderHttpError) {
        throw new Error(`Pipedream authentication failed: ${error.status}`);
      }
      throw error;
    }
    if (!body.access_token) {
      throw new Error(`Pipedream authentication failed: ${body.error ?? "missing access_token"}`);
    }
    this.accessToken = {
      value: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 3_600) * 1_000,
    };
    return body.access_token;
  }
}
