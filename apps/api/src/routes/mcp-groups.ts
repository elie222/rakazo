import type { McpOAuthBroker } from "@rakazo/adapters";
import { recordMcpServerHealth } from "@rakazo/adapters";
import type { Actor, McpOAuthClientKind } from "@rakazo/contracts";
import { McpServerConfigInput } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { AVAILABILITY_SELECT, availableInSpace, isUniqueViolation, lockOwner } from "@rakazo/db";
import type { McpServerGroupConfig } from "../integrations/mcp-groups/mcp-server-groups.js";
import {
  chosenServers,
  groupScope,
  sameMcpEndpoint,
} from "../integrations/mcp-groups/mcp-server-groups.js";
import { assertMcpRemoteEndpoint, MCP_OAUTH_PENDING_MESSAGE } from "../integrations/mcp-servers.js";
import type { RouterContext } from "./context.js";

type BeginSignIn = (
  actor: Actor,
  input: {
    serverId: string;
    redirectUri?: string;
    client?: McpOAuthClientKind;
    capturesLoopback?: boolean;
  },
) => ReturnType<McpOAuthBroker["begin"]>;

/** The operator's server groups: each is one item to connect, one sign-in for all its servers. */
export function mcpGroupRoutes(ctx: RouterContext, beginMcpOAuth: BeginSignIn) {
  const { deps, mcpOAuth, authed, insertMcpServer } = ctx;
  const configured = (id: string): McpServerGroupConfig => {
    const group = deps.env.mcpServerGroups?.find((candidate) => candidate.id === id);
    if (!group) throw new ClientError("NOT_FOUND", "This app group is not available.");
    return group;
  };
  const rowsOf = (actor: Actor, groupId: string) =>
    deps.prisma.mcpServer.findMany({
      where: { ...availableInSpace(actor), groupKey: groupId },
      orderBy: { createdAt: "asc" },
    });

  return {
    list: authed.mcp.groups.list.handler(async ({ context }) => {
      const groups = deps.env.mcpServerGroups ?? [];
      if (groups.length === 0) return [];
      const rows = await deps.prisma.mcpServer.findMany({
        where: { ...availableInSpace(context.actor), groupKey: { in: groups.map((g) => g.id) } },
        orderBy: { createdAt: "asc" },
      });
      return Promise.all(
        groups.map(async (group) => {
          const members = rows.filter((row) => row.groupKey === group.id);
          const states = await Promise.all(
            members.map(async (row) => (await mcpOAuth.summaryFor(row, context.actor)).status),
          );
          // Only the apps the person added count: one they skipped, or one the operator added
          // since, is offered to add rather than asking them to sign in again.
          const status =
            members.length === 0 || states.every((state) => state === "none")
              ? "none"
              : states.every((state) => state === "connected")
                ? "connected"
                : "reconnect";
          return {
            id: group.id,
            name: group.name,
            logo: group.icon ?? null,
            servers: group.servers.map((server) => ({
              name: server.name,
              connected: members.some((row) => sameMcpEndpoint(row.endpoint, server.url)),
            })),
            status,
          } as const;
        }),
      );
    }),
    connect: authed.mcp.groups.connect.handler(async ({ context, input }) => {
      const { actor } = context;
      const group = configured(input.groupId);
      const chosen = chosenServers(group, input.servers);
      await assertMcpRemoteEndpoint(group.issuer, deps);
      for (const server of chosen) await assertMcpRemoteEndpoint(server.url, deps);
      const rows = await deps.prisma
        .$transaction(async (tx) => {
          // Two connects of one group by one person share the servers they add.
          await lockOwner(tx, actor.userId, `mcp-group:${group.id}`);
          const existing = await tx.mcpServer.findMany({
            where: { ...availableInSpace(actor), enabled: true, endpoint: { not: null } },
            include: { availableIn: AVAILABILITY_SELECT },
          });
          for (const server of chosen) {
            const row = existing.find((candidate) =>
              sameMcpEndpoint(candidate.endpoint, server.url),
            );
            if (row && row.groupKey === group.id) continue;
            if (row)
              throw new ClientError(
                "CONFLICT",
                `${server.name} is already added. Remove it to connect ${group.name}.`,
              );
            await insertMcpServer(
              tx,
              actor,
              McpServerConfigInput.parse({
                slug: server.slug,
                name: server.name,
                transport: "streamable_http",
                endpoint: server.url,
              }),
              null,
              { everywhere: true, groupKey: group.id },
            );
          }
          return tx.mcpServer.findMany({
            where: { ...availableInSpace(actor), groupKey: group.id },
            orderBy: { createdAt: "asc" },
          });
        })
        .catch((error: unknown) => {
          if (isUniqueViolation(error))
            throw new ClientError("CONFLICT", `${group.name} is already being connected.`);
          throw error;
        });
      await mcpOAuth.shareGroupClient(actor, group.id, {
        clientId: group.clientId,
        clientSecret: group.clientSecret,
        // The one grant covers every app the person has in the group, the chosen ones and any
        // added before, so adding an app signs in again for the wider set.
        scope: groupScope(
          group,
          group.servers.filter((server) =>
            rows.some((row) => sameMcpEndpoint(row.endpoint, server.url)),
          ),
        ),
        authorizationParams: group.authorizationParams,
        authorizationServer: group.issuer,
      });
      const first = rows.find((row) => row.enabled);
      if (!first) throw new ClientError("CONFLICT", `Turn on a ${group.name} app to connect it.`);
      const signIn = await beginMcpOAuth(actor, {
        serverId: first.id,
        redirectUri: input.redirectUri,
        client: input.client,
        capturesLoopback: input.capturesLoopback,
      });
      return { serverId: first.id, signIn };
    }),
    disconnect: authed.mcp.groups.disconnect.handler(async ({ context, input }) => {
      const { actor } = context;
      const members = await rowsOf(actor, configured(input.groupId).id);
      const [first] = members;
      if (first) {
        await mcpOAuth.disconnect({
          serverId: first.id,
          spaceId: actor.spaceId,
          userId: actor.userId,
        });
        // A health check from before the disconnect would otherwise still read as connected.
        for (const row of await rowsOf(actor, input.groupId))
          await recordMcpServerHealth(
            deps.prisma,
            row.id,
            { status: "unknown", message: MCP_OAUTH_PENDING_MESSAGE },
            row.revision,
          );
      }
      return { ok: true as const };
    }),
  };
}
