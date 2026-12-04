import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ConnectorTool } from "@rakazo/adapter-kit";
import {
  composioMcpToolFields,
  composioToolBatch,
} from "../providers/integration/composio/composio-batch.js";
import {
  executorApprovalFields,
  isExecutorBatchTool,
} from "../providers/integration/executor/executor-approval.js";

export function isMcpBatchTool(tool: Tool, peer: string | undefined): boolean {
  return Boolean(composioToolBatch(tool.name)) || isExecutorBatchTool(peer, tool);
}

type ApprovalLookup = {
  peer: string | undefined;
  connection: { id: string; name: string; revision?: number };
  lookup: (
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ result: unknown; binding: object } | undefined>;
};

/** Combine protocol hints with metadata contributed by the integration adapters. */
export function mcpToolFields(
  tool: Tool,
  endpoint?: string | null,
  approval?: ApprovalLookup,
): Pick<ConnectorTool, "inputSchema" | "readOnly" | "batch" | "outgoingDraft"> {
  return {
    inputSchema: tool.inputSchema,
    readOnly: tool.annotations?.readOnlyHint,
    ...composioMcpToolFields(tool.name, endpoint),
    ...(approval &&
      executorApprovalFields(approval.peer, tool, approval.connection, approval.lookup)),
  };
}
