import { createHash, createHmac } from "node:crypto";
import type {
  AdapterContext,
  ConnectedConnector,
  ConnectorCall,
  ConnectorCatalogItem,
  ConnectorEvent,
  ConnectorRoute,
  ConnectorTool,
  ManagedConnectorProvider,
} from "@rakazo/adapter-kit";
import { catalogToolPrefix } from "../approvals/approval-effect.js";
import {
  CATALOG_EXECUTE,
  catalogEntries,
  DIRECT_TOOL_LIMIT,
  executeLazyCatalogControl,
  isLazyCatalogControlRoute,
  lazyCatalogTools,
  resolveCatalogCall,
} from "../tools/lazy-tool-catalog.js";
import { classifyConnectorError, sanitizeConnectorError } from "./connector-safety.js";

/** Older saved watches can use an action name only when it identifies one account. */
export function resolveAccountToolCall(call: ConnectorCall, tools: ConnectorTool[]) {
  const exact = tools.find((tool) => tool.name === call.tool);
  const matches = tools.filter(
    (tool) => tool.route?.connectionId && tool.route.toolName === call.tool,
  );
  const tool = exact ?? (matches.length === 1 ? matches[0] : undefined);
  return tool ? { tool, call: { ...call, tool: tool.name, route: tool.route } } : undefined;
}

export async function* executeLazyCatalogControlSafe(
  call: ConnectorCall,
  loadTools: () => Promise<ConnectorTool[]>,
  dispatch: (resolved: ConnectorCall) => AsyncIterable<ConnectorEvent>,
): AsyncIterable<ConnectorEvent> {
  try {
    yield* executeLazyCatalogControl(call, catalogEntries(await loadTools()), dispatch);
  } catch (error) {
    yield {
      type: "error",
      reason: classifyConnectorError(error),
      message: sanitizeConnectorError(error),
    };
  }
}

type ApprovedAccount = {
  id: string;
  label: string;
  connectionId: string;
  organizationId?: string;
};

function selectApprovedAccount(
  context: Pick<AdapterContext, "connectedConnections">,
  connectorId: string,
  app: string,
  call: ConnectorCall,
): { ok: true; account: ApprovedAccount } | { ok: false; message: string } {
  const accounts = approvedAccounts(context, connectorId, app);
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
    return {
      ok: false,
      message:
        accounts.length === 0
          ? `No connected ${app} account can be identified. Reconnect ${app}.`
          : "The selected connected account is unavailable. Reload the account's tools.",
    };
  }
  return { ok: true, account };
}

export interface AccountToolInvocation {
  app: string;
  account: ApprovedAccount;
  toolName: string;
  args: ConnectorCall["args"];
  accountContext: AdapterContext;
}

/** Shared catalog-control, account-selection, and completion routing for managed connectors. */
export abstract class ManagedConnectorBase implements ManagedConnectorProvider {
  protected abstract readonly connectorId: string;
  protected readonly missingRouteMessage: string = "The app route is missing";

  abstract describe(): ReturnType<ManagedConnectorProvider["describe"]>;
  abstract catalog(context: AdapterContext, query?: string): Promise<ConnectorCatalogItem[]>;
  abstract listConnectedExternalIds(context: AdapterContext): Promise<string[]>;
  abstract connectionReady(context: AdapterContext, externalId: string): Promise<boolean>;
  abstract begin(
    request: { provider: string; redirectUrl: string },
    context: AdapterContext,
  ): Promise<{ authorizationUrl: string | null; state: string; expiresAt?: string }>;
  abstract revoke(externalId: string, context: AdapterContext): Promise<void>;
  protected abstract loadConnectedTools(context: AdapterContext): Promise<ConnectorTool[]>;
  protected abstract invokeAccountTool(invocation: AccountToolInvocation): Promise<ConnectorEvent>;

  async needsReconnect(context: AdapterContext, externalId: string): Promise<boolean> {
    return approvedAccounts(context, this.connectorId, externalId).length === 0;
  }

  async complete(request: { state: string }): Promise<{ connectionRef: string }> {
    return { connectionRef: request.state };
  }

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const tools = await this.loadConnectedTools(context);
    if (tools.length <= DIRECT_TOOL_LIMIT) return tools;
    return lazyCatalogTools(
      catalogToolPrefix(this.connectorId),
      this.connectorId,
      "app",
      catalogEntries(tools),
    );
  }

  async resolveCall(
    call: ConnectorCall,
    context: AdapterContext,
  ): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
    if (!call.route) return resolveAccountToolCall(call, await this.loadConnectedTools(context));
    // Wrappers have no resourceId; real tools always do.
    if (call.route.resourceId || call.route.toolName !== CATALOG_EXECUTE) return undefined;
    return resolveCatalogCall(call, catalogEntries(await this.loadConnectedTools(context)));
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    if (isLazyCatalogControlRoute(call.route)) {
      yield* executeLazyCatalogControlSafe(
        call,
        () => this.loadConnectedTools(context),
        (resolved) => this.execute(resolved, context),
      );
      return;
    }
    const app = call.route?.resourceId;
    if (!app) {
      yield { type: "error", reason: "invalid_request", message: this.missingRouteMessage };
      return;
    }
    const selected = selectApprovedAccount(context, this.connectorId, app, call);
    if (!selected.ok) {
      yield { type: "error", reason: "not_connected", message: selected.message };
      return;
    }
    yield await this.invokeAccountTool({
      app,
      account: selected.account,
      toolName: call.route?.toolName ?? call.tool,
      args: call.args,
      accountContext: { ...context, organizationId: selected.account.organizationId },
    });
  }
}

export async function listForRemoteRevoke<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    // Nothing was deleted yet, so callers can keep the local connection to retry.
    if (error && typeof error === "object") {
      (error as { remoteRevokePreDelete?: boolean }).remoteRevokePreDelete = true;
    }
    throw error;
  }
}

export async function resolveSingleConnectedAccountId(
  args: [
    userId: string,
    slug: string,
    currentRef: string | null | undefined,
    excludeIds?: string[],
    spaceId?: string,
    organizationId?: string,
  ],
  timeoutMs: number,
  listActiveIds: (context: AdapterContext, slug: string) => Promise<string[]>,
): Promise<string | undefined> {
  const [userId, slug, currentRef, excludeIds = [], spaceId, organizationId] = args;
  const excluded = new Set(excludeIds.filter(Boolean));
  const current = currentRef?.trim() || undefined;
  if (current && current !== slug) return excluded.has(current) ? undefined : current;
  if (!spaceId) return undefined;
  const context = {
    userId,
    spaceId,
    organizationId,
    signal: AbortSignal.timeout(timeoutMs),
  } as AdapterContext;
  const available = (await listActiveIds(context, slug)).filter(
    (id) => Boolean(id) && !excluded.has(id),
  );
  return available.length === 1 ? available[0] : undefined;
}

export function assertHttpsConnectUrl(value: string, providerName: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${providerName} did not return a secure HTTPS connect URL`);
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error(`${providerName} did not return a secure HTTPS connect URL`);
  }
  return url;
}

export function connectorAccountGroup(connection: ConnectedConnector): string {
  return `${connection.externalId} (${connection.displayName}; ${connection.id})`;
}

export function connectorAccountRoute(
  tool: ConnectorTool,
  connection: ConnectedConnector,
): ConnectorRoute {
  return {
    ...tool.route,
    connectorId: connection.connectorId,
    resourceId: tool.route?.resourceId ?? connection.externalId,
    toolName: tool.route?.toolName ?? tool.name,
    connectionId: connection.id,
    resourceRevision: tool.route?.resourceRevision ?? connection.providerRef,
    catalogGroup: connectorAccountGroup(connection),
  };
}

/** Each account gets stable tool names and an opaque local route, even when siblings change. */
export function scopeConnectorTools(
  tools: ConnectorTool[],
  connection: ConnectedConnector,
): ConnectorTool[] {
  return tools.map((tool) => {
    const suffix = createHash("sha256")
      .update(JSON.stringify([connection.id, tool.name]))
      .digest("hex")
      .slice(0, 16);
    return {
      ...tool,
      // Keep the full action name for approval classification. Long names put the
      // account hash first so runtime name truncation cannot erase the account.
      name: tool.name.length <= 46 ? `${tool.name}__${suffix}` : `account_${suffix}__${tool.name}`,
      description: `${tool.description}\nConnected account: ${JSON.stringify(connection.displayName)} (${connection.id})`,
      route: connectorAccountRoute(tool, connection),
    };
  });
}

/**
 * The accounts this workspace approved for `app`, so the provider never picks one itself. A row
 * holding only the app slug cannot name its account and is skipped: the run context omits revoked
 * and pending rows, so it cannot tell which remote account such a row stands for.
 */
export function approvedAccounts(
  context: Pick<AdapterContext, "connectedConnections">,
  connectorId: string,
  app: string,
): ApprovedAccount[] {
  const approved = new Map<string, ApprovedAccount>();
  for (const connection of context.connectedConnections ?? []) {
    if (connection.connectorId !== connectorId || connection.externalId !== app) continue;
    const ref = connection.providerRef?.trim();
    if (ref && ref !== app && !approved.has(ref)) {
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

/** A provider keys a person's connections by this stateless id; changing it orphans them. */
export function connectorActorId(
  identitySecret: string,
  context: Pick<AdapterContext, "organizationId" | "spaceId" | "userId">,
): string {
  return `rkz_${createHmac("sha256", identitySecret)
    .update(
      context.organizationId
        ? `organization:${context.organizationId}`
        : `${context.spaceId}:${context.userId}`,
    )
    .digest("hex")}`;
}
