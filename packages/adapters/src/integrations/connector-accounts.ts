import { createHash, createHmac } from "node:crypto";
import type {
  AdapterContext,
  ConnectedConnector,
  ConnectorCall,
  ConnectorRoute,
  ConnectorTool,
} from "@rakazo/adapter-kit";

/** Older saved watches can use an action name only when it identifies one account. */
export function resolveAccountToolCall(call: ConnectorCall, tools: ConnectorTool[]) {
  const exact = tools.find((tool) => tool.name === call.tool);
  const matches = tools.filter(
    (tool) => tool.route?.connectionId && tool.route.toolName === call.tool,
  );
  const tool = exact ?? (matches.length === 1 ? matches[0] : undefined);
  return tool ? { tool, call: { ...call, tool: tool.name, route: tool.route } } : undefined;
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

/** The action a scoped tool name stands for, without the account hash `scopeConnectorTools` adds. */
export function unscopedConnectorToolName(name: string): string {
  return name.replace(/^account_[0-9a-f]{16}__/, "").replace(/__[0-9a-f]{16}$/, "");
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
): Array<{ id: string; label: string; connectionId: string; organizationId?: string }> {
  const approved = new Map<
    string,
    { id: string; label: string; connectionId: string; organizationId?: string }
  >();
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
