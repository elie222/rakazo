import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { mcpToolFields } from "./remote-mcp.js";

/** The same assignment policy applies to ordinary MCP calls and protocol bridges. */
export function mcpToolAllowed(
  assignment: { allowAllTools: boolean; allowedTools: unknown },
  tool: string,
): boolean {
  return (
    assignment.allowAllTools ||
    (Array.isArray(assignment.allowedTools) && assignment.allowedTools.includes(tool))
  );
}

/** A continuation can confirm a different action every time it runs. */
export function mcpContinuationApproval(toolName: string) {
  return toolName.trim().toLowerCase() === "resume"
    ? { explicitApproval: true, readOnly: false }
    : {};
}

/** A server's tools as its approval list shows them, under the names the approval gate checks. */
export function mcpPermissionTools(
  server: { slug: string; transport: string; endpoint: string | null },
  tools: Tool[],
) {
  return tools.flatMap((tool) => {
    const fields = mcpToolFields(tool, server.transport === "stdio" ? undefined : server.endpoint);
    // A batch tool's rules apply to the actions it names, and a continuation asks every time.
    if (fields.batch || mcpContinuationApproval(tool.name).explicitApproval) return [];
    return [
      {
        name: tool.name,
        description: tool.description ?? tool.name,
        readOnly: fields.readOnly,
        approvalKey: `mcp__${server.slug}__${tool.name}`,
      },
    ];
  });
}
