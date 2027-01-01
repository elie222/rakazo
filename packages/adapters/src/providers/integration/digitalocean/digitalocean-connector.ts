import type {
  AdapterContext,
  ConnectorCatalogItem,
  ConnectorEvent,
  ConnectorTool,
  ManagedConnectorProvider,
} from "@rakazo/adapter-kit";
import { withAbort } from "@rakazo/core";
import { isVitestRuntime } from "@rakazo/core/node/test-runtime";
import { getLogger } from "@rakazo/logging";
import type { AccountToolInvocation } from "../../../integrations/connector-accounts.js";
import {
  approvedAccounts,
  assertHttpsConnectUrl,
  connectorActorId,
  listForRemoteRevoke,
  ManagedConnectorBase,
  resolveSingleConnectedAccountId,
  scopeConnectorTools,
} from "../../../integrations/connector-accounts.js";
import { filterCatalog } from "../../../integrations/connector-catalog.js";
import {
  classifyConnectorError,
  redactConnectorPayload,
  sanitizeConnectorError,
} from "../../../integrations/connector-safety.js";
import { ProviderHttpError, providerHttpJson } from "../../../network/provider-http.js";

const CONNECTOR_ID = "digitalocean";
const API_BASE = "https://api.digitalocean.com/v2/action-gateway";
const ACTIONS_BASE = "https://actions.do-ai.run";
const DIRECTORY_TTL_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
export const MAX_DIGITALOCEAN_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface DigitalOceanConnectorConfig {
  token: string;
  identitySecret: string;
}

export interface DigitalOceanEnvironmentValues {
  digitaloceanActionGatewayToken?: string;
  encryptionKey: string;
}

/** Action Gateway's own token when set, else the deployment's one DigitalOcean token. */
export function digitalOceanActionGatewayTokenFromEnv(
  source: NodeJS.ProcessEnv,
): string | undefined {
  return (
    source.DIGITALOCEAN_ACTION_GATEWAY_TOKEN?.trim() ||
    source.DIGITALOCEAN_TOKEN?.trim() ||
    undefined
  );
}

export function digitalOceanConfigFromEnv(
  values: DigitalOceanEnvironmentValues,
): DigitalOceanConnectorConfig {
  return {
    token: values.digitaloceanActionGatewayToken?.trim() ?? "",
    identitySecret: values.encryptionKey,
  };
}

export function isDigitalOceanEnabled(config: Partial<DigitalOceanConnectorConfig>): boolean {
  return Boolean(config.token && config.identitySecret && !isVitestRuntime());
}

export interface DigitalOceanConnectorDependencies {
  fetch?: typeof fetch;
}

type GatewayProvider = {
  name: string;
  display_name?: string;
  description?: string;
  auth_types?: string[];
  connection_parameters?: Array<{ required?: boolean }>;
};

type GatewayCredential = { id: string; provider: string; kind?: string; status?: string };

type GatewayConnection = { id: string; provider: string; user_id: string; status: string };

type GatewayTool = {
  name: string;
  toolSlug?: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
};

type ToolResult = {
  status?: string;
  output?: unknown;
  error?: { message?: string };
  _meta?: { status?: string };
};

class DigitalOceanHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * DigitalOcean Action Gateway: connections keyed by an actor id we derive per user and Space,
 * and tool calls through one endpoint per actor that allows every call, since Rakazo asks for
 * approval itself.
 */
export class DigitalOceanConnector extends ManagedConnectorBase {
  protected readonly connectorId = CONNECTOR_ID;
  private directory?: { value: ConnectorCatalogItem[]; expiresAt: number };
  private directoryRequest?: Promise<ConnectorCatalogItem[]>;
  private readonly tools = new Map<string, { value: ConnectorTool[]; expiresAt: number }>();
  private readonly endpoints = new Map<string, Promise<string>>();

  constructor(
    private readonly config: DigitalOceanConnectorConfig,
    private readonly dependencies: DigitalOceanConnectorDependencies = {},
  ) {
    super();
  }

  describe() {
    return {
      id: CONNECTOR_ID,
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
      apps.map((app) => ({ ...app, connected: connectedSet.has(app.slug) })),
      query ?? "",
    );
  }

  async warmDirectory(): Promise<void> {
    await this.apps();
  }

  async listConnectedExternalIds(context: AdapterContext): Promise<string[]> {
    return [...new Set((await this.activeConnections(context)).map(({ provider }) => provider))];
  }

  async listConnectedRefs(context: AdapterContext): Promise<string[]> {
    return (await this.activeConnections(context)).map(({ id }) => id);
  }

  async connectionReady(context: AdapterContext, externalId: string): Promise<boolean> {
    return (await this.activeConnections(context, externalId)).length > 0;
  }

  async begin(
    request: { provider: string; redirectUrl: string },
    context: AdapterContext,
  ): Promise<{ authorizationUrl: string | null; state: string; expiresAt?: string }> {
    const credentialId = (await this.teamCredentials(context.signal)).get(request.provider);
    const response = await this.request<{
      connection: GatewayConnection;
      authorization?: { connect_url?: string; expires_at?: string } | null;
    }>(
      `${API_BASE}/connections`,
      {
        method: "POST",
        body: JSON.stringify({
          provider: request.provider,
          user_id: this.actorId(context),
          ...(credentialId && { credential: { team_credential: { credential_id: credentialId } } }),
        }),
      },
      context.signal,
    );
    const connectUrl = response.authorization?.connect_url;
    return {
      authorizationUrl: connectUrl
        ? assertHttpsConnectUrl(connectUrl, "DigitalOcean").toString()
        : null,
      state: response.connection.id,
      ...(response.authorization?.expires_at && { expiresAt: response.authorization.expires_at }),
    };
  }

  /** Each actor has one connection per app, so a slug ref resolves to it when it is unclaimed. */
  async resolveConnectedAccountId(
    ...args: Parameters<NonNullable<ManagedConnectorProvider["resolveConnectedAccountId"]>>
  ): Promise<string | undefined> {
    return resolveSingleConnectedAccountId(args, REQUEST_TIMEOUT_MS, async (context, slug) =>
      (await this.activeConnections(context, slug)).map(({ id }) => id),
    );
  }

  async revoke(ref: string, context: AdapterContext): Promise<void> {
    const connections = await listForRemoteRevoke(() => this.connections(context));
    const targets = connections.filter(({ id, provider }) => id === ref || provider === ref);
    await Promise.all(targets.map(({ id }) => this.deleteConnection(id, context.signal)));
  }

  async revokeUnreferencedAccounts(
    slug: string,
    keepAccountIds: string[],
    context: AdapterContext,
  ): Promise<void> {
    const keep = new Set(keepAccountIds.filter(Boolean));
    const orphans = (await this.activeConnections(context, slug)).filter(({ id }) => !keep.has(id));
    await Promise.all(orphans.map(({ id }) => this.deleteConnection(id, context.signal)));
  }

  async listAppTools(context: AdapterContext, externalId: string): Promise<ConnectorTool[]> {
    return this.appTools(externalId, context.signal);
  }

  protected loadConnectedTools(context: AdapterContext): Promise<ConnectorTool[]> {
    return this.connectedTools(context);
  }

  protected async invokeAccountTool({
    app,
    toolName,
    args,
    accountContext,
  }: AccountToolInvocation): Promise<ConnectorEvent> {
    try {
      const result = await this.invoke(accountContext, toolName, args);
      if (result?.status === "succeeded") {
        return {
          type: "result",
          data: redactConnectorPayload(result.output, [this.config.token]),
        };
      }
      const step = result?._meta?.status;
      const needsAuth =
        step === "requires_authorization" || step === "requires_connection_configuration";
      return {
        type: "error",
        reason: needsAuth ? "auth_required" : "tool_error",
        message: needsAuth
          ? `Reconnect ${app}.`
          : sanitizeConnectorError(result?.error?.message ?? "The action failed", [
              this.config.token,
            ]),
      };
    } catch (error) {
      return {
        type: "error",
        reason: classifyConnectorError(error),
        message: sanitizeConnectorError(error, [this.config.token]),
      };
    }
  }

  private async invoke(
    context: AdapterContext,
    tool: string,
    args: unknown,
  ): Promise<ToolResult | undefined> {
    const actorId = this.actorId(context);
    const send = async (endpointId: string) =>
      this.request<{ results?: Array<{ result?: ToolResult }> }>(
        `${ACTIONS_BASE}/tools/invoke`,
        {
          method: "POST",
          headers: { "x-endpoint-id": endpointId, "x-actor-id": actorId },
          body: JSON.stringify({ tools: [{ tool, arguments: args ?? {} }] }),
        },
        context.signal,
      );
    const endpointId = await this.endpointFor(actorId, context.signal);
    try {
      return (await send(endpointId)).results?.[0]?.result;
    } catch (error) {
      if (!(error instanceof DigitalOceanHttpError && error.status === 404)) throw error;
      // Resend only when the endpoint was really gone, so an approved write never runs twice.
      this.endpoints.delete(actorId);
      const replacement = await this.endpointFor(actorId, context.signal);
      if (replacement === endpointId) throw error;
      return (await send(replacement)).results?.[0]?.result;
    }
  }

  private endpointFor(actorId: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    let promise = this.endpoints.get(actorId);
    if (!promise) {
      const created = this.findOrCreateEndpoint(actorId);
      this.endpoints.set(actorId, created);
      created.catch(() => {
        if (this.endpoints.get(actorId) === created) this.endpoints.delete(actorId);
      });
      promise = created;
    }
    return withAbort(promise, signal);
  }

  private async findOrCreateEndpoint(actorId: string): Promise<string> {
    const existing = await this.findEndpoint(actorId);
    if (existing) return existing;
    try {
      const created = await this.request<{ endpoint: { id: string } }>(`${API_BASE}/endpoints`, {
        method: "POST",
        body: JSON.stringify({
          name: actorId,
          version: { actor_id: actorId, policy: { defaultAction: "allow" } },
        }),
      });
      return created.endpoint.id;
    } catch (error) {
      // Another process created it first.
      if (!(error instanceof DigitalOceanHttpError && error.status === 409)) throw error;
      const raced = await this.findEndpoint(actorId);
      if (!raced) throw error;
      return raced;
    }
  }

  private async findEndpoint(actorId: string): Promise<string | undefined> {
    const query = new URLSearchParams({ name: actorId, actor_id: actorId });
    const response = await this.request<{ endpoints?: Array<{ id: string; name?: string }> }>(
      `${API_BASE}/endpoints?${query}`,
    );
    // The list filters are not trusted to match exactly; another actor's endpoint must never be used.
    return response.endpoints?.find((endpoint) => endpoint.name === actorId)?.id;
  }

  private async connectedTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const apps = [
      ...new Set(
        (context.connectedConnections ?? [])
          .filter((connection) => connection.connectorId === CONNECTOR_ID)
          .map((connection) => connection.externalId),
      ),
    ];
    const groups = await Promise.all(
      apps.map(async (app) => {
        try {
          const tools = await this.appTools(app, context.signal);
          return approvedAccounts(context, CONNECTOR_ID, app).flatMap((account) =>
            scopeConnectorTools(tools, {
              id: account.connectionId,
              connectorId: CONNECTOR_ID,
              externalId: app,
              displayName: account.label,
              providerRef: account.id,
            }),
          );
        } catch (error) {
          // One unavailable app must not hide the tools of the others.
          getLogger().error(
            `${CONNECTOR_ID} discovery failed for app ${app}:`,
            sanitizeConnectorError(error, [this.config.token]),
          );
          return [];
        }
      }),
    );
    return groups.flat();
  }

  private async appTools(app: string, signal: AbortSignal): Promise<ConnectorTool[]> {
    const cached = this.tools.get(app);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const tools: ConnectorTool[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const query = new URLSearchParams({
        toolkit_id: app,
        page: String(page),
        per_page: String(PAGE_SIZE),
      });
      const response = await this.request<{
        tools?: GatewayTool[];
        pagination?: { total?: number };
      }>(`${API_BASE}/tools?${query}`, {}, signal);
      const items = response.tools ?? [];
      for (const tool of items) {
        const name = tool.toolSlug ?? `${app}_${tool.name}`;
        tools.push({
          name,
          description: tool.description || tool.title || name,
          inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
          ...(tool.annotations?.readOnlyHint !== undefined && {
            readOnly: tool.annotations.readOnlyHint,
          }),
          route: { connectorId: CONNECTOR_ID, resourceId: app, toolName: name },
        });
      }
      if (items.length < PAGE_SIZE || page * PAGE_SIZE >= (response.pagination?.total ?? 0)) break;
    }
    this.tools.set(app, { value: tools, expiresAt: Date.now() + DIRECTORY_TTL_MS });
    return tools;
  }

  private async apps(): Promise<ConnectorCatalogItem[]> {
    if (this.directory && this.directory.expiresAt > Date.now()) return this.directory.value;
    this.directoryRequest ??= this.loadApps().finally(() => {
      this.directoryRequest = undefined;
    });
    return this.directoryRequest;
  }

  /** Apps a person can connect with one sign-in: no setup values to type in, and an OAuth app to sign in through. */
  private async loadApps(): Promise<ConnectorCatalogItem[]> {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const [response, credentials] = await Promise.all([
      this.request<{ providers?: GatewayProvider[] }>(`${API_BASE}/tools/providers`, {}, signal),
      this.teamCredentials(signal),
    ]);
    const apps = (response.providers ?? [])
      .filter((provider) => {
        if (provider.connection_parameters?.some((parameter) => parameter.required)) return false;
        const auth = provider.auth_types ?? [];
        return (
          auth.includes("oauth") ||
          (auth.includes("user_oauth_app") && credentials.has(provider.name))
        );
      })
      .map((provider) => ({
        connectorId: CONNECTOR_ID,
        slug: provider.name,
        name: provider.display_name || provider.name,
        ...(provider.description && { description: provider.description }),
        logo: null,
        connected: false,
        noAuth: false,
      }));
    this.directory = { value: apps, expiresAt: Date.now() + DIRECTORY_TTL_MS };
    return apps;
  }

  /** The OAuth apps the team registered, by app, which connections use instead of DigitalOcean's. */
  private async teamCredentials(signal: AbortSignal): Promise<Map<string, string>> {
    const response = await this.request<{ credentials?: GatewayCredential[] }>(
      `${API_BASE}/provider-credentials`,
      {},
      signal,
    );
    const byApp = new Map<string, string>();
    for (const credential of response.credentials ?? []) {
      if (
        credential.kind === "PROVIDER_CREDENTIAL_KIND_OAUTH_CLIENT" &&
        credential.status === "PROVIDER_CREDENTIAL_STATUS_ACTIVE" &&
        !byApp.has(credential.provider)
      )
        byApp.set(credential.provider, credential.id);
    }
    return byApp;
  }

  private async activeConnections(
    context: AdapterContext,
    app?: string,
  ): Promise<GatewayConnection[]> {
    return (await this.connections(context, app)).filter(({ status }) => status === "active");
  }

  private async connections(context: AdapterContext, app?: string): Promise<GatewayConnection[]> {
    const actorId = this.actorId(context);
    const connections: GatewayConnection[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const query = new URLSearchParams({
        user_id: actorId,
        page: String(page),
        per_page: String(PAGE_SIZE),
      });
      if (app) query.set("provider", app);
      const response = await this.request<{
        connections?: GatewayConnection[];
        pagination?: { total?: number };
      }>(`${API_BASE}/connections?${query}`, {}, context.signal);
      const items = response.connections ?? [];
      // The user_id filter matches substrings.
      connections.push(...items.filter((connection) => connection.user_id === actorId));
      if (items.length < PAGE_SIZE || page * PAGE_SIZE >= (response.pagination?.total ?? 0)) break;
    }
    return connections;
  }

  private async deleteConnection(id: string, signal: AbortSignal): Promise<void> {
    try {
      await this.request(
        `${API_BASE}/connections/${encodeURIComponent(id)}`,
        { method: "DELETE" },
        signal,
      );
    } catch (error) {
      if (!(error instanceof DigitalOceanHttpError && error.status === 404)) throw error;
    }
  }

  /** DigitalOcean keys connections by this stateless id; changing it orphans them. */
  private actorId(context: AdapterContext): string {
    return connectorActorId(this.config.identitySecret, context).slice(0, 64);
  }

  private async request<T = unknown>(
    url: string,
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<T> {
    try {
      return await providerHttpJson<T>({
        url,
        method: init.method,
        bearerToken: this.config.token,
        headers: { "content-type": "application/json", ...init.headers },
        rawBody: init.body,
        timeoutMs: REQUEST_TIMEOUT_MS,
        signal,
        maxBytes: MAX_DIGITALOCEAN_RESPONSE_BYTES,
        tooLargeMessage: "DigitalOcean response is too large.",
        readErrorBody: true,
        emptyValue: {} as T,
        fetch: this.dependencies.fetch,
      });
    } catch (error) {
      if (error instanceof ProviderHttpError) {
        throw new DigitalOceanHttpError(
          error.status,
          sanitizeConnectorError(
            `DigitalOcean returned HTTP ${error.status}: ${errorText(error.bodyText)}`,
            [this.config.token],
          ),
        );
      }
      throw error;
    }
  }
}

function errorText(body: string): string {
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: { message?: unknown } };
    const message = parsed.message ?? parsed.error?.message;
    if (typeof message === "string") return message;
  } catch {
    // Not JSON; show the text.
  }
  return body.slice(0, 500);
}
