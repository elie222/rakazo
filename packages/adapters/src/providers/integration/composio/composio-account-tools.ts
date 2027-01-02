import type {
  AdapterContext,
  ConnectedConnector,
  ConnectorCall,
  ConnectorEvent,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { catalogToolPrefix } from "../../../approvals/approval-effect.js";
import {
  connectorAccountGroup,
  scopeConnectorTools,
} from "../../../integrations/connector-accounts.js";
import {
  CATALOG_EXECUTE,
  CATALOG_SEARCH,
  catalogEntries,
  catalogGroupLabel,
  DIRECT_TOOL_LIMIT,
  deferredCatalogTools,
  executeLazyCatalogControl,
  isLazyCatalogControlRoute,
  lazyCatalogTools,
  resolveCatalogCall,
} from "../../../tools/lazy-tool-catalog.js";
import {
  COMPOSIO_ACCOUNT_SEARCH,
  COMPOSIO_ACCOUNT_SEARCH_HINT,
  PREVIOUS_COMPOSIO_ACCOUNT_SEARCH,
} from "./composio-account-tools.tool-definition.js";
import { composioSlugKey } from "./composio-connection-state.js";
import type { ComposioSession } from "./composio-connector.js";
import {
  classifyComposioError,
  classifyComposioResultError,
  composioResultError,
  sanitizeIntegrationError,
  sanitizePayload,
  withRecoveryHint,
} from "./composio-errors.js";

export function composioOwner(context: Pick<AdapterContext, "userId" | "organizationId">) {
  return context.organizationId ? `organization:${context.organizationId}` : context.userId;
}

function scopedAccounts(context: AdapterContext) {
  const accounts = (context.connectedConnections ?? []).filter(
    (account) => account.connectorId === "composio",
  );
  const personalCounts = new Map<string, number>();
  for (const account of accounts) {
    if (account.organizationId) continue;
    const app = account.externalId.toLowerCase();
    personalCounts.set(app, (personalCounts.get(app) ?? 0) + 1);
  }
  return accounts.filter(
    (account) =>
      account.organizationId || (personalCounts.get(account.externalId.toLowerCase()) ?? 0) > 1,
  );
}

/** Composio tool slugs are prefixed with their toolkit slug, including multi-execute items. */
export function callUsesToolkit(call: ConnectorCall, toolkit: string, toolkits: string[]): boolean {
  const prefix = `${composioSlugKey(toolkit)}_`;
  const tools = Array.isArray(call.args?.tools) ? call.args.tools : [];
  const slugs = [
    call.tool,
    ...tools.map((item) =>
      item && typeof item === "object" ? (item as { tool_slug?: unknown }).tool_slug : undefined,
    ),
  ];
  return slugs.some((slug) => {
    if (typeof slug !== "string") return false;
    const key = composioSlugKey(slug);
    if (!key.startsWith(prefix)) return false;
    // A longer connected toolkit owns its tools (e.g. GITHUB_MCP, not GITHUB).
    return !toolkits.some((candidate) => {
      const candidatePrefix = `${composioSlugKey(candidate)}_`;
      return candidatePrefix.length > prefix.length && key.startsWith(candidatePrefix);
    });
  });
}

/** The viewer's own Composio accounts, not their organization's. */
export function personalComposioConnections(context: AdapterContext) {
  return (context.connectedConnections ?? []).filter(
    ({ connectorId, organizationId }) => connectorId === "composio" && !organizationId,
  );
}

export function personalSessionConnections(
  context: AdapterContext,
  scoped = scopedAccounts(context),
) {
  const scopedIds = new Set(scoped.map(({ id }) => id));
  return personalComposioConnections(context).filter(({ id }) => !scopedIds.has(id));
}

export function scopedAccountCallError(
  call: ConnectorCall,
  context: AdapterContext,
): string | undefined {
  const scoped = scopedAccounts(context);
  if (scoped.length === 0) return undefined;
  const connections = personalSessionConnections(context, scoped);
  const sharedToolkits = new Set(connections.map(({ externalId }) => composioSlugKey(externalId)));
  const toolkits = [...connections, ...scoped].map(({ externalId }) => externalId);
  const scopedOnly = scoped.find(
    ({ externalId }) =>
      !sharedToolkits.has(composioSlugKey(externalId)) &&
      callUsesToolkit(call, externalId, toolkits),
  );
  if (!scopedOnly) return undefined;
  const app = scopedOnly.externalId;
  const accounts = scoped.filter(
    ({ externalId }) => composioSlugKey(externalId) === composioSlugKey(app),
  );
  const groups = accounts.map((account) =>
    JSON.stringify(catalogGroupLabel(connectorAccountGroup(account), "account", account.id)),
  );
  const reason =
    accounts.length > 1
      ? `${app} has more than one connected account.`
      : `${app} is connected through an organization account.`;
  return `${reason} Use the account-specific tool for the account you want, or if ${COMPOSIO_ACCOUNT_SEARCH} is available, call it with one of these group labels: ${groups.join(", ")}.`;
}

function accountRef(account: ConnectedConnector) {
  const ref = account.providerRef?.trim();
  return ref && ref.toLowerCase() !== account.externalId.toLowerCase() ? ref : undefined;
}

/** Accounts sharing an app have exact routes to sessions scoped to their credentials. */
export function composioAccountTools(
  list: (context: AdapterContext, app: string) => Promise<ConnectorTool[]>,
  sessionFor: (
    context: AdapterContext,
    connection: ConnectedConnector,
  ) => Promise<{ session?: ComposioSession; connectedAccounts: Record<string, string[]> }>,
  isNoAuth: (app: string) => Promise<boolean | undefined>,
  prepareArgs: (
    tool: string,
    args: Record<string, unknown>,
    context: AdapterContext,
  ) => Promise<Record<string, unknown>>,
) {
  // Keep app definitions stable from discovery through execution. Account routes
  // and permissions still come from the current call, never from the snapshot.
  const catalogsByRun = new WeakMap<AbortSignal, Map<string, Promise<ConnectorTool[]>>>();

  async function tools(context: AdapterContext) {
    context.signal.throwIfAborted();
    let catalogs = catalogsByRun.get(context.signal);
    if (!catalogs) {
      catalogs = new Map();
      catalogsByRun.set(context.signal, catalogs);
    }
    const groups = await Promise.all(
      scopedAccounts(context).map(async (account) => {
        if (!accountRef(account)) {
          const noAuth = await isNoAuth(account.externalId);
          // A directory outage can leave a slug-only route discoverable. Execution
          // still requires a verified no-auth toolkit before opening an unpinned session.
          if (noAuth === false || (noAuth === undefined && !account.providerRef?.trim())) return [];
        }
        const app = account.externalId.toLowerCase();
        let catalog = catalogs.get(app);
        if (!catalog) {
          catalog = list(context, account.externalId).catch((error) => {
            catalogs.delete(app);
            getLogger().warn("Connected account tools unavailable", {
              error: sanitizeIntegrationError(error),
            });
            return [];
          });
          catalogs.set(app, catalog);
        }
        return scopeConnectorTools(await catalog, account);
      }),
    );
    return groups.flat();
  }

  async function* execute(
    call: ConnectorCall,
    context: AdapterContext,
  ): AsyncIterable<ConnectorEvent> {
    try {
      if (isLazyCatalogControlRoute(call.route)) {
        yield* executeLazyCatalogControl(call, catalogEntries(await tools(context)), (resolved) =>
          execute(resolved, context),
        );
        return;
      }
      const route = call.route;
      const account = context.connectedConnections?.find(
        ({ id, connectorId, externalId, providerRef }) =>
          connectorId === "composio" &&
          route?.connectionId === id &&
          route.resourceId === externalId &&
          route.resourceRevision === providerRef,
      );
      if (!account || !route) {
        yield {
          type: "error",
          reason: "not_connected",
          message: "The selected connected account is unavailable.",
        };
        return;
      }
      const ref = accountRef(account);
      if (!ref && !(await isNoAuth(account.externalId))) {
        yield {
          type: "error",
          reason: "auth_required",
          message: "The selected account needs to be reconnected.",
        };
        return;
      }
      const { session, connectedAccounts } = await sessionFor(
        { ...context, organizationId: account.organizationId },
        account,
      );
      if (!session || (ref && !Object.values(connectedAccounts).some((ids) => ids.includes(ref)))) {
        yield {
          type: "error",
          reason: "auth_required",
          message: "The selected account needs to be reconnected.",
        };
        return;
      }
      const result = await session.execute(
        route.toolName,
        await prepareArgs(route.toolName, call.args, context),
        undefined,
        { signal: context.signal },
      );
      if (result.error || result.resultType !== "completed") {
        const rawError = composioResultError(
          result.error || `${route.toolName} failed`,
          result.data,
        );
        yield {
          type: "error",
          reason: classifyComposioResultError(rawError),
          message: withRecoveryHint(sanitizeIntegrationError(rawError)),
        };
        return;
      }
      yield { type: "result", data: sanitizePayload({ data: result.data, logId: result.logId }) };
    } catch (error) {
      yield {
        type: "error",
        reason: classifyComposioError(error),
        message: withRecoveryHint(sanitizeIntegrationError(error)),
      };
      // As in ComposioConnector.execute: a cancelled call may have run, so it gets no result.
      context.signal.throwIfAborted();
    }
  }

  async function discoverTools(context: AdapterContext) {
    if (context.mcpDiscovery && !context.pinnedWatch) {
      if (!scopedAccounts(context).length) return [];
      return accountSearchNames(
        deferredCatalogTools(
          catalogToolPrefix("composio"),
          "composio",
          "app",
          context.mcpDiscovery === "resume" ? await tools(context) : undefined,
        ),
      );
    }
    const available = await tools(context);
    if (context.pinnedWatch || available.length <= DIRECT_TOOL_LIMIT) return available;
    return accountSearchNames(
      lazyCatalogTools(catalogToolPrefix("composio"), "composio", "app", catalogEntries(available)),
    );
  }

  function accountSearchNames(catalog: ConnectorTool[]) {
    return catalog.map((tool) =>
      tool.route?.toolName === CATALOG_SEARCH
        ? {
            ...tool,
            name: COMPOSIO_ACCOUNT_SEARCH,
            previousName: PREVIOUS_COMPOSIO_ACCOUNT_SEARCH,
            description: `${COMPOSIO_ACCOUNT_SEARCH_HINT} ${tool.description}`,
          }
        : tool,
    );
  }

  return {
    discoverTools,
    async resolveCall(call: ConnectorCall, context: AdapterContext) {
      if (!call.route && call.tool === PREVIOUS_COMPOSIO_ACCOUNT_SEARCH) {
        const tool = (await discoverTools(context)).find(
          ({ name }) => name === COMPOSIO_ACCOUNT_SEARCH,
        );
        return tool ? { call: { ...call, tool: tool.name, route: tool.route }, tool } : undefined;
      }
      if (!call.route && !call.connectionId) {
        // Saved watches and pages name the account's tool, which a large catalog does not list.
        const tool = (await tools(context)).find(({ name }) => name === call.tool);
        return tool && { call: { ...call, route: tool.route }, tool };
      }
      if (!isLazyCatalogControlRoute(call.route) || call.route?.toolName !== CATALOG_EXECUTE)
        return undefined;
      return resolveCatalogCall(call, catalogEntries(await tools(context)));
    },
    execute,
  };
}
