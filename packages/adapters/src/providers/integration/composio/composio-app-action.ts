import type { AdapterContext, ConnectorCall, ConnectorTool } from "@rakazo/adapter-kit";
import { callUsesToolkit, personalSessionConnections } from "./composio-account-tools.js";
import { isComposioOutage } from "./composio-errors.js";
import { asConnectorTools } from "./composio-tool-mapping.js";

/**
 * A session lists only its search tools, so a bare app action is looked up by name. Only an app
 * with a single personal account qualifies: a routed call keeps its account, and an app with
 * several accounts is advertised per account, so a bare name there resolves to nothing.
 */
export async function resolveComposioAppAction(
  call: ConnectorCall,
  context: AdapterContext,
  retrieve: (slug: string, signal: AbortSignal) => Promise<unknown>,
): Promise<{ call: ConnectorCall; tool: ConnectorTool } | undefined> {
  if (call.route || call.connectionId) return undefined;
  const personal = (context.connectedConnections ?? [])
    .filter(({ connectorId, organizationId }) => connectorId === "composio" && !organizationId)
    .map(({ externalId }) => externalId);
  // The owning app is decided among every personal account, from the action's own name.
  const action: ConnectorCall = { tool: call.tool, args: {}, executionId: call.executionId };
  const owner = personal.find((toolkit) => callUsesToolkit(action, toolkit, personal));
  const single = personalSessionConnections(context).map(({ externalId }) => externalId);
  if (!owner || !single.includes(owner)) return undefined;
  context.signal.throwIfAborted();
  let item: unknown;
  try {
    item = await retrieve(call.tool, context.signal);
  } catch (error) {
    // An unknown action resolves to nothing; an outage surfaces so the caller can retry.
    if (context.signal.aborted || isComposioOutage(error)) throw error;
    return undefined;
  }
  const [tool] = asConnectorTools([item]);
  return tool?.name === call.tool ? { call: { ...call, route: tool.route }, tool } : undefined;
}
