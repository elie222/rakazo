import { recordMcpServerHealth } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { McpServer as McpServerRow, Prisma } from "@rakazo/db";
import { personalOrOrganizationItemIn } from "@rakazo/db";
import { operatorClientFor } from "../integrations/mcp-groups/mcp-server-groups.js";
import { assertMcpRemoteEndpoint, MCP_OAUTH_PENDING_MESSAGE } from "../integrations/mcp-servers.js";
import type { RouterContext } from "./context.js";

/**
 * The other servers of a group this caller can see. `personalOrOrganizationItemIn` is only
 * an `OR`, so it has to sit inside `AND`: a sibling `OR` would drop the caller's scope.
 */
export function otherGroupServersWhere(
  actor: Actor,
  groupKey: string,
  serverId: string,
): Prisma.McpServerWhereInput {
  return {
    AND: [personalOrOrganizationItemIn(actor), { groupKey, id: { not: serverId } }],
  };
}

export function mcpGroupHelpers(ctx: RouterContext) {
  const { deps, mcpOAuth } = ctx;
  /** The other servers of the group `serverId` belongs to; none for a lone server. */
  async function groupMates(actor: Actor, serverId: string) {
    const server = await deps.prisma.mcpServer.findFirst({
      where: { id: serverId, ...personalOrOrganizationItemIn(actor) },
      select: { groupKey: true },
    });
    return server?.groupKey ? otherGroupServersWhere(actor, server.groupKey, serverId) : null;
  }

  /** Resets health and kicks off probes for the other servers sharing `serverId`'s group. */
  async function probeGroupMates(
    actor: Actor,
    serverId: string,
    probe: (server: McpServerRow) => Promise<unknown>,
  ): Promise<void> {
    const mates = await groupMates(actor, serverId);
    if (!mates) return;
    const rest = await deps.prisma.mcpServer.findMany({
      where: mates,
    });
    for (const mate of rest) {
      await recordMcpServerHealth(
        deps.prisma,
        mate.id,
        { status: "unknown", message: null },
        mate.revision,
      );
    }
    for (const mate of rest) await probe(mate);
  }

  /** Marks the other servers of `serverId`'s group as pending sign-in after a disconnect. */
  async function resetDisconnectedGroupMates(actor: Actor, serverId: string): Promise<void> {
    const mates = await groupMates(actor, serverId);
    if (!mates) return;
    for (const mate of await deps.prisma.mcpServer.findMany({ where: mates })) {
      await recordMcpServerHealth(
        deps.prisma,
        mate.id,
        { status: "unknown", message: MCP_OAUTH_PENDING_MESSAGE },
        mate.revision,
      );
    }
  }

  /**
   * A server added on its own at an address one of the operator's groups lists signs in with that
   * group's client, for its own scopes only, apart from the group's sign-in. A client entered stays.
   */
  async function adoptOperatorClient(actor: Actor, serverId: string): Promise<void> {
    const groups = deps.env.mcpServerGroups;
    if (!groups?.length) return;
    const server = await deps.prisma.mcpServer.findFirst({
      where: { id: serverId, ...personalOrOrganizationItemIn(actor), enabled: true },
      select: { endpoint: true, groupKey: true },
    });
    if (!server || server.groupKey) return;
    const client = operatorClientFor(groups, server.endpoint);
    if (!client) return;
    await assertMcpRemoteEndpoint(client.authorizationServer, deps);
    const revision = await mcpOAuth.adoptOperatorClient(serverId, actor, client);
    // An earlier "needs a client" outcome no longer holds.
    if (revision !== undefined)
      await recordMcpServerHealth(
        deps.prisma,
        serverId,
        { status: "unknown", message: MCP_OAUTH_PENDING_MESSAGE },
        revision,
      );
  }

  return { probeGroupMates, resetDisconnectedGroupMates, adoptOperatorClient };
}
