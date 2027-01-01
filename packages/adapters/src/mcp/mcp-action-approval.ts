import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AdapterContext, ConnectorErrorReason } from "@rakazo/adapter-kit";
import type { McpServer, PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  currentMcpAssignment,
  mcpToolAllowed,
  organizationToolAllowed,
} from "./mcp-tool-permissions.js";

export type McpToolOutcome =
  | { result: CallToolResult; binding: object; secrets: string[] }
  | { error: string; reason?: ConnectorErrorReason };

export class McpApprovalConnectionChanged extends Error {
  constructor() {
    super("MCP connection changed before the call could run");
  }
}

/** Metadata for an authorized wrapper. Its result cannot reach the bot or ask for input. */
export async function lookupMcpApprovalActions(
  prisma: PrismaClient,
  expected: Pick<McpServer, "id" | "revision">,
  { wrapper, lookup }: { wrapper: string; lookup: string },
  context: AdapterContext,
  invoke: (server: McpServer, recheck: () => Promise<void>) => Promise<McpToolOutcome>,
) {
  const authorizedServer = async () => {
    const assignment = await currentMcpAssignment(prisma, expected.id, context);
    // The bot receives only the wrapper. Its internal lookup still needs organization access.
    return assignment &&
      assignment.server.revision === expected.revision &&
      mcpToolAllowed(assignment, wrapper) &&
      organizationToolAllowed(assignment.server, lookup)
      ? assignment.server
      : null;
  };
  const server = await authorizedServer();
  if (!server) return undefined;
  const outcome = await invoke(server, async () => {
    if (!(await authorizedServer())) throw new McpApprovalConnectionChanged();
  });
  if ("error" in outcome || outcome.result.isError) {
    if (!context.signal.aborted)
      getLogger().warn("mcp.approval_actions.lookup_failed", {
        reason: "error" in outcome ? outcome.error : "MCP server reported an error",
      });
    return undefined;
  }
  return { result: outcome.result, binding: outcome.binding };
}
