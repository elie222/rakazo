import { persistPreparedSecret } from "@rakazo/adapters";
import type { Actor, McpServerAccountInput } from "@rakazo/contracts";
import { McpServerConfigInput } from "@rakazo/contracts";
import { ClientError, deriveMcpSlug } from "@rakazo/core";
import { IsolationError, isUniqueViolation, personalOrOrganizationItemIn } from "@rakazo/db";
import type { RouterContext } from "./context.js";

/** Another account of the member's own remote server: the same address and bots, with its own
 * OAuth client and sign-in. Its name gives its tools names of their own. */
export function mcpServerAccountRoutes(ctx: RouterContext) {
  const { deps, authed, prepareMcpServer, insertMcpServer, announceMcpServer } = ctx;

  async function addAccount(actor: Actor, input: McpServerAccountInput) {
    const owner = { spaceId: actor.spaceId, userId: actor.userId };
    const parent = await deps.prisma.mcpServer.findFirst({
      where: { id: input.id, ...personalOrOrganizationItemIn(actor), userId: actor.userId },
    });
    if (!parent) throw new IsolationError();
    if (parent.transport === "stdio" || !parent.endpoint || parent.accountOfId)
      throw new ClientError("BAD_REQUEST", "This MCP server cannot have other accounts.");
    const botIds = parent.allBots
      ? null
      : (
          await deps.prisma.botMcpServer.findMany({
            where: { ...owner, serverId: parent.id, bot: { archivedAt: null } },
            select: { botId: true },
          })
        ).map((row) => row.botId);
    const name = `${parent.name.slice(0, 117 - input.name.length).trim()} (${input.name})`;
    const config = McpServerConfigInput.parse({
      slug: deriveMcpSlug(name),
      name,
      description: parent.description,
      transport: parent.transport,
      endpoint: parent.endpoint,
      verbatimResults: parent.verbatimResults,
      oauthClient: input.oauthClient,
      oauthClientRefId: input.oauthClientRefId,
    });
    const stored = await prepareMcpServer(actor, config);
    // A refused save drops the credential stored for it.
    const row = await persistPreparedSecret(deps.prisma, deps.secrets, stored ?? undefined, () =>
      deps.prisma.$transaction(async (tx) => {
        const row = await insertMcpServer(tx, actor, config, stored, {
          everywhere: true,
          allBots: botIds === null,
          accountOfId: parent.id,
        });
        if (botIds?.length)
          await tx.botMcpServer.createMany({
            data: botIds.map((botId) => ({ ...owner, botId, serverId: row.id })),
            skipDuplicates: true,
          });
        return row;
      }),
    ).catch((error: unknown) => {
      // The slug comes from the name, so this account's name is already taken.
      if (isUniqueViolation(error))
        throw new ClientError("CONFLICT", "An MCP server with that name already exists.");
      throw error;
    });
    return announceMcpServer(row, actor);
  }

  return {
    addAccount: authed.mcp.servers.addAccount.handler(({ context, input }) =>
      addAccount(context.actor, input),
    ),
  };
}
