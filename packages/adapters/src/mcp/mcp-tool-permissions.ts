import type { AdapterContext } from "@autobots/adapter-kit";
import type { PrismaClient } from "@autobots/db";
import { personalOrOrganizationItemIn } from "@autobots/db";
import { getLogger } from "@autobots/logging";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { mcpToolFields } from "../integrations/mcp-tool-metadata.js";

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

/** A server every agent may use acts as an assignment that allows all its tools. */
export function sharedMcpAssignment<Server extends { id: string }>(server: Server) {
  return { serverId: server.id, allowAllTools: true, allowedTools: [] as unknown, server };
}

export async function currentMcpAssignment(
  prisma: Pick<PrismaClient, "botMcpServer" | "mcpServer">,
  serverId: string,
  context: AdapterContext,
) {
  if (!context.botId) return null;
  const usable = { enabled: true, ...personalOrOrganizationItemIn(context) };
  return (
    (await prisma.botMcpServer.findFirst({
      where: {
        botId: context.botId,
        serverId,
        spaceId: context.spaceId,
        userId: context.userId,
        server: usable,
      },
      include: { server: true },
    })) ??
    (await prisma.mcpServer
      .findFirst({ where: { ...usable, id: serverId, allBots: true } })
      .then((server) => (server ? sharedMcpAssignment(server) : null)))
  );
}

/**
 * Stale allowlist entries are filtered out below with no error. Discovery already has the
 * live tool list, so compare once and warn when string allowlist names are missing from the
 * server. Non-string JSON values are ignored for both the missing list and the ratio.
 */
export function allowlistDrift(
  allowedTools: unknown,
  offered: Array<{ name: string }>,
): { missing: string[]; offered: number; stringAllowedCount: number } {
  const names = new Set(offered.map((tool) => tool.name));
  const allowed = Array.isArray(allowedTools) ? allowedTools : [];
  const stringAllowed = allowed.filter((name): name is string => typeof name === "string");
  return {
    missing: stringAllowed.filter((name) => !names.has(name)),
    offered: names.size,
    stringAllowedCount: stringAllowed.length,
  };
}

export function reportAllowlistDrift(
  assignment: { allowAllTools: boolean; allowedTools: unknown; server: { slug: string } },
  offered: Array<{ name: string }>,
  context: { spaceId: string; botId?: string },
): void {
  if (assignment.allowAllTools) return;
  const drift = allowlistDrift(assignment.allowedTools, offered);
  if (drift.missing.length === 0) return;
  getLogger().warn(
    `mcp allowlist drift on ${assignment.server.slug}: ${drift.missing.length}/${drift.stringAllowedCount} allowed tools are not offered (server offers ${drift.offered})`,
    {
      spaceId: context.spaceId,
      botId: context.botId,
      // Cap the list: the point is to name the drift, not to print an allowlist.
      missing: drift.missing.slice(0, 10),
    },
  );
}

/** A continuation can confirm a different action every time it runs. */
export function mcpContinuationApproval(toolName: string) {
  return toolName.trim().toLowerCase() === "resume"
    ? { explicitApproval: true, readOnly: false }
    : {};
}

export function mcpToolName(slug: string, toolName: string): string {
  return `mcp__${slug}__${toolName}`;
}

/** A server's tools as its approval list shows them, under the names the approval gate checks. */
export function mcpPermissionTools(
  server: { slug: string; endpoint: string | null; transport: string },
  tools: Tool[],
  peer?: string,
) {
  return tools.flatMap((tool) => {
    const fields = mcpToolFields(tool, server.transport === "stdio" ? undefined : server.endpoint, {
      peer,
    });
    // A batch tool's rules apply to the actions it names, and a continuation asks every time.
    if (fields.batch || mcpContinuationApproval(tool.name).explicitApproval) return [];
    return [
      {
        name: tool.name,
        description: tool.description ?? tool.name,
        readOnly: fields.readOnly,
        approvalKey: mcpToolName(server.slug, tool.name),
      },
    ];
  });
}
