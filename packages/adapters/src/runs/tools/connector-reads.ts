import type { ConnectorCall, ConnectorTool } from "@rakazo/adapter-kit";
import type { batchActions } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { attachesFile } from "../../mcp/mcp-connector.tool-definition.js";
import { CATALOG_LOAD, CATALOG_SEARCH } from "../../tools/lazy-tool-catalog.js";
import type { RunContext } from "../assembly/run-context.js";

export async function connectorReads(
  ctx: RunContext,
  connectorCall: ConnectorCall,
  connectorTool: ConnectorTool | undefined,
  batch: ReturnType<typeof batchActions> | undefined,
  approvalName: string,
  name: string,
  args: Record<string, unknown>,
) {
  const { deps, context } = ctx;
  const approvalScope = connectorTool?.batch?.approvalScope;
  // A file attached from the bot's computer goes out with the call, whatever the tool declares.
  const declaredReadOnly = attachesFile(connectorCall.route, args)
    ? false
    : connectorTool?.readOnly;
  // Search and load return a list or a schema. They never read or change user data.
  const catalogControlRead =
    !connectorCall.route?.connectionId &&
    !connectorCall.route?.resourceId &&
    (connectorCall.route?.toolName === CATALOG_SEARCH ||
      connectorCall.route?.toolName === CATALOG_LOAD);
  const toolDiscoveryRead =
    catalogControlRead ||
    (connectorTool?.toolDiscovery === true && declaredReadOnly !== false && !batch);
  // A batch tool declared as a write makes each of its actions one.
  const declaredReadOnlyFor = (toolName: string) =>
    approvalScope
      ? false
      : toolName === approvalName || toolName === name || declaredReadOnly === false
        ? declaredReadOnly
        : ctx.tools.connector.get(toolName)?.readOnly;
  // A read only a provider that vets its tools' effects declared skips approval; a server's own
  // hint never does (see connectorToolRequiresApproval). A failed lookup leaves the call asking.
  const batchReads =
    !approvalScope && batch?.complete && batch.actions.length && deps.connector?.declaredReads
      ? await bestEffort(
          "connector.declared_reads",
          deps.connector.declaredReads(connectorCall, batch.actions, context),
        )
      : undefined;
  // A batch action is vetted only by the batch's own provider, never by a same-named tool elsewhere.
  const vettedReadFor = (toolName: string) =>
    !batch && (toolName === approvalName || toolName === name)
      ? connectorTool?.readOnlyVetted === true
      : batchReads?.has(toolName) === true;
  return { toolDiscoveryRead, declaredReadOnlyFor, vettedReadFor };
}
