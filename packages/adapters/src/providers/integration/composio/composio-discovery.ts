import type { AdapterContext, ConnectedConnector, ConnectorTool } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { personalSessionConnections } from "./composio-account-tools.js";
import { COMPOSIO_MULTI_EXECUTE_TOOL } from "./composio-batch.js";
import { createCatalogCache } from "./composio-catalog-cache.js";
import type { ComposioSession } from "./composio-connector.js";
import { isComposioOutage, sanitizeIntegrationError } from "./composio-errors.js";
import { returnsToolSchemas } from "./composio-file-inputs.js";
import { asConnectorTools } from "./composio-tool-mapping.js";

export function personalDiscovery(
  catalog: () => Promise<ComposioSession>,
  sessionForExecute: (
    userId: string,
    connections: ConnectedConnector[],
  ) => Promise<{ session?: ComposioSession }>,
) {
  // Only the project's catalog can populate this cache. Account sessions remain private.
  const routerCache = createCatalogCache<ConnectorTool>();
  function routerTools() {
    return routerCache.get(async () => {
      const session = await catalog();
      const tools = asConnectorTools(await session.tools());
      // Account management, sandbox and individual app actions are never
      // granted by a catalog session. Execution still checks live account pins.
      return tools.filter(
        (tool) => returnsToolSchemas(tool.name) || tool.name === COMPOSIO_MULTI_EXECUTE_TOOL,
      );
    });
  }

  async function discover(context: AdapterContext): Promise<ConnectorTool[]> {
    const connections = personalSessionConnections(context);
    if (connections.length === 0) return [];
    try {
      if (context.mcpDiscovery === "deferred" && !context.pinnedWatch) {
        const started = performance.now();
        const cached = Boolean(routerCache.peek());
        const router = await routerTools();
        // Some compatible providers expose only direct actions.
        const supported =
          router.some((tool) => tool.name === COMPOSIO_MULTI_EXECUTE_TOOL) &&
          router.some((tool) => tool.name === "COMPOSIO_SEARCH_TOOLS");
        getLogger().info("composio.router_discovery", {
          "composio.router_cached": cached,
          "composio.router_supported": supported,
          "composio.router_ms": Math.round(performance.now() - started),
        });
        if (supported) return router;
      }
      const { session } = await sessionForExecute(context.userId, connections);
      if (!session) return [];
      return asConnectorTools(await session.tools());
    } catch (error) {
      // An outage or a cancelled request hides the tools for this turn only.
      if (!isComposioOutage(error)) throw error;
      getLogger().warn("composio tool discovery unavailable", {
        error: sanitizeIntegrationError(error),
      });
      return [];
    }
  }

  return { warm: routerTools, discover };
}
