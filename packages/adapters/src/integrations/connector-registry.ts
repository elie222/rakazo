import type {
  AdapterContext,
  ConnectorCall,
  ConnectorEvent,
  ConnectorProvider,
  ConnectorTool,
  ManagedConnectorProvider,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import type { ComposioProvider } from "../providers/integration/composio/composio-connector.js";
import { sanitizeIntegrationError } from "../providers/integration/composio/composio-connector.js";

/**
 * The connector a request, card or tool call means when it names none. Stored cards and older
 * clients predate connector ids, so this cannot change.
 */
export const DEFAULT_CONNECTOR_ID = "composio";

export class ConnectorRegistry implements ConnectorProvider {
  readonly defaultConnectorId = DEFAULT_CONNECTOR_ID;
  private readonly providers = new Map<string, ConnectorProvider>();

  constructor(providers: ConnectorProvider[]) {
    for (const provider of providers) {
      const id = provider.describe().id;
      if (this.providers.has(id)) throw new Error(`Duplicate connector id ${id}`);
      this.providers.set(id, provider);
    }
  }

  managedProviders(): ManagedConnectorProvider[] {
    return [...this.providers.values()].filter(isManagedConnectorProvider);
  }

  managed(id: string): ManagedConnectorProvider | undefined {
    const provider = this.providers.get(id);
    return provider && isManagedConnectorProvider(provider) ? provider : undefined;
  }

  /** Release run-scoped state of every provider that keeps it. */
  endRun(runId: string): void {
    for (const provider of this.providers.values()) provider.endRun?.(runId);
  }

  describe() {
    return {
      id: "connector-registry",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { discover: true, oauth: true, secretsBrokered: true },
    };
  }

  async discoverTools(context: AdapterContext): Promise<ConnectorTool[]> {
    const discovered: ConnectorTool[] = [];
    const used = new Set<string>();
    const providerTools = await Promise.all(
      [...this.providers].map(async ([connectorId, provider]) => {
        try {
          return [connectorId, await provider.discoverTools(context)] as const;
        } catch (error) {
          getLogger().error("connector discovery failed", sanitizeIntegrationError(error), {
            "connector.id": connectorId,
          });
          return [connectorId, []] as const;
        }
      }),
    );
    for (const [connectorId, tools] of providerTools) {
      for (const tool of tools) {
        let name = tool.name;
        if (used.has(name)) name = `${connectorId}.${name}`;
        let suffix = 2;
        while (used.has(name)) {
          name = `${connectorId}.${tool.name}.${suffix}`;
          suffix += 1;
        }
        used.add(name);
        discovered.push({
          ...vetted(this.providers.get(connectorId), tool),
          ...(name !== tool.name ? { providerName: tool.name } : {}),
          name,
          route: tool.route ?? { connectorId, toolName: tool.name },
        });
      }
    }
    return discovered;
  }

  /** The provider a call runs on, with the call and context narrowed to its connected account. */
  private scoped(call: ConnectorCall, context: AdapterContext) {
    const connectorId = call.route?.connectorId ?? this.defaultConnectorId;
    const provider = this.providers.get(connectorId);
    if (!provider) return { error: `unknown connector ${connectorId}` };
    const connectionId = call.route?.connectionId ?? call.connectionId;
    if (
      connectionId &&
      !context.connectedConnections?.some(
        (connection) => connection.id === connectionId && connection.connectorId === connectorId,
      )
    )
      return { error: "The selected connected account is unavailable." };
    const scopedContext = connectionId
      ? {
          ...context,
          connectedConnections: context.connectedConnections!.filter(
            (connection) =>
              connection.id === connectionId && connection.connectorId === connectorId,
          ),
        }
      : context;
    return {
      provider,
      call: { ...call, connectionId, tool: call.route?.toolName ?? call.tool },
      context: scopedContext,
    };
  }

  async *execute(call: ConnectorCall, context: AdapterContext): AsyncIterable<ConnectorEvent> {
    const scoped = this.scoped(call, context);
    if (scoped.error !== undefined) {
      yield { type: "error", message: scoped.error };
      return;
    }
    yield* scoped.provider.execute(scoped.call, scoped.context);
  }

  async computerFiles(call: ConnectorCall, context: AdapterContext) {
    const scoped = this.scoped(call, context);
    if (scoped.error !== undefined) throw new Error(scoped.error);
    return scoped.provider.computerFiles?.(scoped.call, scoped.context);
  }

  async resolveCall(
    call: ConnectorCall,
    context: AdapterContext,
  ): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
    const connectorId = call.route?.connectorId;
    if (!connectorId) {
      for (const provider of this.providers.values()) {
        const resolved = await provider.resolveCall?.(call, context);
        if (resolved) return { ...resolved, tool: vetted(provider, resolved.tool) };
      }
      return undefined;
    }
    const provider = this.providers.get(connectorId);
    const resolved = await provider?.resolveCall?.(
      { ...call, tool: call.route?.toolName ?? call.tool },
      context,
    );
    return resolved && { ...resolved, tool: vetted(provider, resolved.tool) };
  }

  async declaredReads(
    call: ConnectorCall,
    actions: readonly string[],
    context: AdapterContext,
  ): Promise<ReadonlySet<string>> {
    const provider = this.providers.get(call.route?.connectorId ?? this.defaultConnectorId);
    if (!provider?.declaredReads || !vetsToolEffects(provider)) return new Set();
    return provider.declaredReads(call, actions, context);
  }
}

function vetsToolEffects(provider: ConnectorProvider): boolean {
  return provider.describe().capabilities.vetsToolEffects === true;
}

/** A tool's listing cannot vouch for itself: only its provider's descriptor marks a read vetted. */
function vetted(provider: ConnectorProvider | undefined, tool: ConnectorTool): ConnectorTool {
  const { readOnlyVetted: _claimed, ...rest } = tool;
  return provider && tool.readOnly === true && vetsToolEffects(provider)
    ? { ...rest, readOnlyVetted: true }
    : rest;
}

function isManagedConnectorProvider(
  provider: ConnectorProvider,
): provider is ManagedConnectorProvider {
  const candidate = provider as Partial<ManagedConnectorProvider>;
  return (
    typeof candidate.catalog === "function" &&
    typeof candidate.begin === "function" &&
    typeof candidate.complete === "function" &&
    typeof candidate.connectionReady === "function" &&
    typeof candidate.listConnectedExternalIds === "function" &&
    typeof candidate.revoke === "function"
  );
}

export function createConnectorStack(
  composio: ComposioProvider | undefined,
  providers: ConnectorProvider[] = [],
) {
  return {
    composio,
    connector: new ConnectorRegistry([...(composio ? [composio] : []), ...providers]),
  };
}
