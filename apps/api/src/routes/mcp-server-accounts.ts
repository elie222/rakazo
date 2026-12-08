import { createHash } from "node:crypto";
import { lockMcpOAuthClient, mcpToolName, persistPreparedSecret } from "@rakazo/adapters";
import type { Actor, McpServerAccountInput } from "@rakazo/contracts";
import {
  connectionToolRuleValue,
  McpServerConfigInput,
  parseConnectionToolRuleValue,
} from "@rakazo/contracts";
import { ClientError, deriveMcpSlug } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  allowConnectedTool,
  IsolationError,
  isUniqueViolation,
  lockOwner,
  mcpServerToolKeys,
  personalOrOrganizationItemIn,
  runAsSystemInTransaction,
  spaceAvailability,
} from "@rakazo/db";
import { withNewMcpOAuthClient } from "../integrations/mcp-oauth-clients.js";
import type { RouterContext } from "./context.js";

const ACCOUNT_COPY_REASON = "copy the member's own bots and tool rules to their new MCP account";

const shortHash = (value: string, length: number) =>
  createHash("sha256").update(value).digest("hex").slice(0, length);

/** The parent's slug shortened to make room for the label's, so the two never collide; once
 * shortened it keeps a hash of the whole, so parents alike only at the start stay apart. A label
 * with no Latin letters or digits gets a hash of itself, so the same label always gives the same
 * slug and a second account of that name is refused. */
export function accountSlug(parentSlug: string, label: string): string {
  const own = /[a-z0-9]/i.test(label)
    ? deriveMcpSlug(label).slice(0, 40)
    : `account-${shortHash(label.trim().normalize("NFKC").toLowerCase(), 10)}`;
  const room = 63 - own.length;
  const parent =
    parentSlug.length > room
      ? `${parentSlug.slice(0, room - 7)}-${shortHash(parentSlug, 6)}`
      : parentSlug;
  return `${parent}-${own}`;
}

/** The member's approval rules for the parent's tools, in every Space and account-wide, also
 * cover the account's tools of the same name, so a confirmation they asked for still applies.
 * Only the stricter ones: an "always allow" was given for the parent's sign-in, not this one's. */
async function copyToolRules(
  tx: Prisma.TransactionClient,
  userId: string,
  parent: { id: string; slug: string },
  account: { id: string; slug: string; name: string },
) {
  const prefix = mcpToolName(parent.slug, "").toLowerCase();
  // A tool rule names the tool; a batch action's rule names the server it runs through.
  const renamed = <T extends { matchKind: string; matchValue: string }>(rules: T[]) =>
    rules.flatMap((rule) => {
      if (rule.matchKind === "connection_tool") {
        const action = parseConnectionToolRuleValue(rule.matchValue);
        if (action?.connectionId !== parent.id) return [];
        const { connectionRevision: _, ...scoped } = action;
        const matchValue = connectionToolRuleValue({
          ...scoped,
          connectionId: account.id,
          connectionName: account.name,
        });
        return [{ ...rule, matchValue }];
      }
      if (!rule.matchValue.toLowerCase().startsWith(prefix)) return [];
      return [
        { ...rule, matchValue: mcpToolName(account.slug, rule.matchValue.slice(prefix.length)) },
      ];
    });
  const select = { effect: true, matchKind: true, matchValue: true } as const;
  const stricter = {
    matchKind: { in: ["tool", "connection_tool"] },
    effect: { not: "always_allow" },
  };
  const [spaceRules, accountRules] = await Promise.all([
    tx.actionApprovalRule.findMany({
      where: { createdByUserId: userId, ...stricter },
      select: { ...select, spaceId: true, createdByUserId: true },
    }),
    tx.userActionApprovalRule.findMany({
      where: { userId, ...stricter },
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
    // A plugin's server is removed and placed with the plugin, which knows nothing of accounts.
    if (parent.transport === "stdio" || !parent.endpoint || parent.accountOfId || parent.installId)
      throw new ClientError("BAD_REQUEST", "This MCP server cannot have other accounts.");
    // Kept in the parent's Space, so a Space transfer never splits an account from its server.
    if (parent.spaceId !== actor.spaceId)
      throw new ClientError(
        "BAD_REQUEST",
        "Add accounts to this MCP server from the Space it was added in.",
      );
    const accountConfig = (server: typeof parent) =>
      McpServerConfigInput.parse({
        slug: accountSlug(server.slug, input.name),
        name: `${server.name.slice(0, 117 - input.name.length).trim()} (${input.name})`,
        description: server.description,
        transport: server.transport,
        endpoint: server.endpoint,
        verbatimResults: server.verbatimResults,
        // An account of a disabled server stays off until the user turns it on.
        enabled: server.enabled,
        headers: input.headers,
        oauthClient: input.oauthClient,
        oauthClientRefId: input.oauthClientRefId,
      });
    const config = accountConfig(parent);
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
            current.transport !== parent.transport ||
            current.endpoint !== parent.endpoint
          )
            throw new ClientError("CONFLICT", "This MCP server changed. Try again.");
          const oauthClientRefId = await link(tx);
          const locked = accountConfig(current);
          const row = await insertMcpServer(
            tx,
            actor,
            oauthClientRefId ? { ...locked, oauthClientRefId } : locked,
            stored,
            {
              // The account is where its parent is and keeps the parent's bots and tool limits.
              availability: spaceAvailability(current),
              allBots: current.allBots,
              accountOfId: current.id,
            },
          );
          // A Space allows a server by its id, so an account is a new tool there, like a new server.
          await allowConnectedTool(tx, actor, mcpServerToolKeys(row));
          // The account reaches every Space its parent does, so the member's own bots and
          // rules there come along, not just the ones this Space's row security shows.
          await runAsSystemInTransaction(tx, ACCOUNT_COPY_REASON, async () => {
            // A server open to every bot still holds a bot's own tool limits in its assignment, and an
            // archived bot keeps its own for when it is restored.
            const assignments = await tx.botMcpServer.findMany({
              where: { userId: actor.userId, serverId: current.id },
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
            await copyToolRules(tx, actor.userId, current, row);
          });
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
