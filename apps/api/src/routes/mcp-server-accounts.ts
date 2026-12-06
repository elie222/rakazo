import { lockMcpOAuthClient, mcpToolName, persistPreparedSecret } from "@rakazo/adapters";
import type { Actor, McpServerAccountInput } from "@rakazo/contracts";
import { McpServerConfigInput } from "@rakazo/contracts";
import { ClientError, deriveMcpSlug } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  IsolationError,
  isUniqueViolation,
  lockOwner,
  personalOrOrganizationItemIn,
  spaceAvailability,
} from "@rakazo/db";
import { withNewMcpOAuthClient } from "../integrations/mcp-oauth-clients.js";
import type { RouterContext } from "./context.js";

/** The parent's slug shortened to make room for the label's, so the two never collide: a label
 * with no Latin letters still derives a slug of its own. */
export function accountSlug(parentSlug: string, label: string): string {
  const own = deriveMcpSlug(label).slice(0, 40);
  return `${parentSlug.slice(0, 63 - own.length)}-${own}`;
}

/** The member's approval rules for the parent's tools, in every Space and account-wide, also
 * cover the account's tools of the same name, so a confirmation they asked for still applies. */
async function copyToolRules(
  tx: Prisma.TransactionClient,
  userId: string,
  parentSlug: string,
  slug: string,
) {
  const prefix = mcpToolName(parentSlug, "").toLowerCase();
  const renamed = <T extends { matchValue: string }>(rules: T[]) =>
    rules
      .filter((rule) => rule.matchValue.toLowerCase().startsWith(prefix))
      .map((rule) => ({
        ...rule,
        matchValue: mcpToolName(slug, rule.matchValue.slice(prefix.length)),
      }));
  const select = { effect: true, matchKind: true, matchValue: true } as const;
  const [spaceRules, accountRules] = await Promise.all([
    tx.actionApprovalRule.findMany({
      where: { createdByUserId: userId, matchKind: "tool" },
      select: { ...select, spaceId: true, createdByUserId: true },
    }),
    tx.userActionApprovalRule.findMany({
      where: { userId, matchKind: "tool" },
      select: { ...select, userId: true },
    }),
  ]);
  await tx.actionApprovalRule.createMany({ data: renamed(spaceRules), skipDuplicates: true });
  await tx.userActionApprovalRule.createMany({ data: renamed(accountRules), skipDuplicates: true });
}

/** Another account of the member's own remote server: the same address, Spaces and bots, with
 * its own OAuth client, headers and sign-in. Its name gives its tools names of their own. */
export function mcpServerAccountRoutes(ctx: RouterContext) {
  const { deps, authed, prepareMcpServer, insertMcpServer, announceMcpServer } = ctx;

  async function addAccount(actor: Actor, input: McpServerAccountInput) {
    const ownParent = {
      id: input.id,
      ...personalOrOrganizationItemIn(actor),
      userId: actor.userId,
    };
    const parent = await deps.prisma.mcpServer.findFirst({ where: ownParent });
    if (!parent) throw new IsolationError();
    if (parent.transport === "stdio" || !parent.endpoint || parent.accountOfId)
      throw new ClientError("BAD_REQUEST", "This MCP server cannot have other accounts.");
    // Kept in the parent's Space, so a Space transfer never splits an account from its server.
    if (parent.spaceId !== actor.spaceId)
      throw new ClientError(
        "BAD_REQUEST",
        "Add accounts to this MCP server from the Space it was added in.",
      );
    const name = `${parent.name.slice(0, 117 - input.name.length).trim()} (${input.name})`;
    const config = McpServerConfigInput.parse({
      slug: accountSlug(parent.slug, input.name),
      name,
      description: parent.description,
      transport: parent.transport,
      endpoint: parent.endpoint,
      verbatimResults: parent.verbatimResults,
      headers: input.headers,
      oauthClient: input.oauthClient,
      oauthClientRefId: input.oauthClientRefId,
    });
    // A refused save drops the credentials stored for it, a new saved client's included.
    const row = await withNewMcpOAuthClient(deps, actor, input.newOAuthClient, async (link) => {
      const stored = await prepareMcpServer(actor, config);
      return persistPreparedSecret(deps.prisma, deps.secrets, stored ?? undefined, () =>
        deps.prisma.$transaction(async (tx) => {
          // Names, then the saved client, then the server, as a rename or an availability change
          // takes them, so neither waits on the other.
          await lockOwner(tx, actor.userId, "names:mcpServer");
          if (input.oauthClientRefId) await lockMcpOAuthClient(tx, input.oauthClientRefId);
          await tx.$queryRaw`SELECT id FROM mcp_servers WHERE id = ${parent.id} FOR UPDATE`;
          // Read under the lock, so an access change saved meanwhile reaches the account.
          const current = await tx.mcpServer.findFirst({
            where: ownParent,
            include: { availableIn: AVAILABILITY_SELECT },
          });
          if (!current) throw new IsolationError();
          if (
            current.spaceId !== parent.spaceId ||
            current.slug !== parent.slug ||
            current.endpoint !== parent.endpoint
          )
            throw new ClientError("CONFLICT", "This MCP server changed. Try again.");
          const oauthClientRefId = await link(tx);
          const row = await insertMcpServer(
            tx,
            actor,
            oauthClientRefId ? { ...config, oauthClientRefId } : config,
            stored,
            {
              // The account is where its parent is and keeps the parent's bots and tool limits.
              availability: spaceAvailability(current),
              allBots: current.allBots,
              accountOfId: current.id,
            },
          );
          if (!current.allBots) {
            const assignments = await tx.botMcpServer.findMany({
              where: { userId: actor.userId, serverId: current.id, bot: { archivedAt: null } },
              select: { spaceId: true, botId: true, allowAllTools: true, allowedTools: true },
            });
            await tx.botMcpServer.createMany({
              data: assignments.map((assignment) => ({
                ...assignment,
                allowedTools: assignment.allowedTools as Prisma.InputJsonValue,
                userId: actor.userId,
                serverId: row.id,
              })),
              skipDuplicates: true,
            });
          }
          await copyToolRules(tx, actor.userId, current.slug, row.slug);
          return row;
        }),
      );
    }).catch((error: unknown) => {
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
