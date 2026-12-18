import type {
  AdapterContext,
  ConnectorCall,
  ConnectorCatalogItem,
  ConnectorEvent,
  ConnectorTool,
  ManagedConnectorProvider,
} from "@rakazo/adapter-kit";
import { readResponseWithin, withAbort } from "@rakazo/core";
import { isVitestRuntime } from "@rakazo/core/node/test-runtime";
import { getLogger } from "@rakazo/logging";
import { catalogToolPrefix } from "../../../approvals/approval-effect.js";
import {
  approvedAccounts,
  connectorActorId,
  resolveAccountToolCall,
  scopeConnectorTools,
} from "../../../integrations/connector-accounts.js";
import { filterCatalog } from "../../../integrations/connector-catalog.js";
import {
  combineSignals,
  redactConnectorPayload,
  sanitizeConnectorError,
} from "../../../integrations/connector-safety.js";
import {
  CATALOG_EXECUTE,
  catalogEntries,
  DIRECT_TOOL_LIMIT,
  executeLazyCatalogControl,
  isLazyCatalogControlRoute,
  lazyCatalogTools,
  resolveCatalogCall,
} from "../../../tools/lazy-tool-catalog.js";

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
export class DigitalOceanConnector implements ManagedConnectorProvider {
  private directory?: { value: ConnectorCatalogItem[]; expiresAt: number };
  private directoryRequest?: Promise<ConnectorCatalogItem[]>;
  private readonly tools = new Map<string, { value: ConnectorTool[]; expiresAt: number }>();
  private readonly endpoints = new Map<string, Promise<string>>();

  constructor(
    private readonly config: DigitalOceanConnectorConfig,
    private readonly dependencies: DigitalOceanConnectorDependencies = {},
  ) {}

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

  async needsReconnect(context: AdapterContext, externalId: string): Promise<boolean> {
    return approvedAccounts(context, CONNECTOR_ID, externalId).length === 0;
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
      authorizationUrl: connectUrl ? secureConnectUrl(connectUrl) : null,
      state: response.connection.id,
      ...(response.authorization?.expires_at && { expiresAt: response.authorization.expires_at }),
    };
  }

  async complete(request: { state: string }): Promise<{ connectionRef: string }> {
    return { connectionRef: request.state };
  }

  /** Each actor has one connection per app, so a slug ref resolves to it when it is unclaimed. */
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
    if (current && current !== slug) return excluded.has(current) ? undefined : current;
    if (!spaceId) return undefined;
    const context = {
      userId,
      spaceId,
      organizationId,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    } as AdapterContext;
    const available = (await this.activeConnections(context, slug))
      .map(({ id }) => id)
      .filter((id) => !excluded.has(id));
    return available.length === 1 ? available[0] : undefined;
  }

  async revoke(ref: string, context: AdapterContext): Promise<void> {
    let connections: GatewayConnection[];
    try {
      connections = await this.connections(context);
    } catch (error) {
      // Nothing was deleted yet, so callers can keep the local connection to retry.
      if (error && typeof error === "object") {
        (error as { remoteRevokePreDelete?: boolean }).remoteRevokePreDelete = true;
      }
      throw error;
    }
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

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const tools = await this.connectedTools(context);
    if (tools.length <= DIRECT_TOOL_LIMIT) return tools;
    return lazyCatalogTools(
      catalogToolPrefix(CONNECTOR_ID),
      CONNECTOR_ID,
      "app",
      catalogEntries(tools),
    );
  }

  async resolveCall(
    call: ConnectorCall,
    context: AdapterContext,
  ): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
    if (!call.route) return resolveAccountToolCall(call, await this.connectedTools(context));
    // Wrappers have no resourceId; real tools always do.
    if (call.route.resourceId || call.route.toolName !== CATALOG_EXECUTE) return undefined;
    return resolveCatalogCall(call, catalogEntries(await this.connectedTools(context)));
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    if (isLazyCatalogControlRoute(call.route)) {
      try {
        yield* executeLazyCatalogControl(
          call,
          catalogEntries(await this.connectedTools(context)),
          (resolved) => this.execute(resolved, context),
        );
      } catch (error) {
        yield { type: "error", message: sanitizeConnectorError(error) };
      }
      return;
    }
    const app = call.route?.resourceId;
    if (!app) {
      yield { type: "error", message: "The app route is missing" };
      return;
    }
    const accounts = approvedAccounts(context, CONNECTOR_ID, app);
    const selected = call.route?.connectionId ?? call.connectionId;
    const account = selected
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
      };
      return;
    }
    try {
      const result = await this.invoke(
        { ...context, organizationId: account.organizationId },
        call.route?.toolName ?? call.tool,
        call.args,
      );
      if (result?.status === "succeeded") {
        yield { type: "result", data: redactConnectorPayload(result.output, [this.config.token]) };
        return;
      }
      const step = result?._meta?.status;
      yield {
        type: "error",
        message:
          step === "requires_authorization" || step === "requires_connection_configuration"
            ? `Reconnect ${app}.`
            : sanitizeConnectorError(result?.error?.message ?? "The action failed", [
                this.config.token,
              ]),
      };
    } catch (error) {
      yield { type: "error", message: sanitizeConnectorError(error, [this.config.token]) };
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
    const requestAbort = combineSignals(signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    const response = await (this.dependencies.fetch ?? globalThis.fetch)(url, {
      ...init,
      headers: {
        authorization: `Bearer ${this.config.token}`,
        "content-type": "application/json",
        ...init.headers,
      },
      signal: requestAbort,
    });
    const bytes = await readResponseWithin(response, {
      maxBytes: MAX_DIGITALOCEAN_RESPONSE_BYTES,
      tooLargeMessage: "DigitalOcean response is too large.",
      signal: requestAbort,
    });
    const body = new TextDecoder().decode(bytes);
    if (!response.ok) {
      throw new DigitalOceanHttpError(
        response.status,
        sanitizeConnectorError(
          `DigitalOcean returned HTTP ${response.status}: ${errorText(body)}`,
          [this.config.token],
        ),
      );
    }
    return (body ? JSON.parse(body) : {}) as T;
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

function secureConnectUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("DigitalOcean did not return a secure HTTPS connect URL");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("DigitalOcean did not return a secure HTTPS connect URL");
  }
  return url.toString();
}
