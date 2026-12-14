import type { ConnectorTool } from "@autobots/adapter-kit";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { composioMcpToolFields } from "../providers/integration/composio/composio-batch.js";
import { executorApprovalFields } from "../providers/integration/executor/executor-approval.js";

/** Combine protocol hints with metadata contributed by the integration adapters. */
export function mcpToolFields(
  tool: Tool,
  endpoint?: string | null,
  options?: { peer?: string; approval?: Parameters<typeof executorApprovalFields>[2] },
): Pick<ConnectorTool, "inputSchema" | "readOnly" | "batch" | "outgoingDraft"> {
  return {
    inputSchema: tool.inputSchema,
    readOnly: tool.annotations?.readOnlyHint,
    ...composioMcpToolFields(tool.name, endpoint),
    ...executorApprovalFields(options?.peer, tool, options?.approval),
  };
}
