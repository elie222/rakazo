import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  assertEditableBotInSpace,
  assertMcpConnectionAllowed,
  IsolationError,
  personalOrOrganizationItemIn,
} from "@rakazo/db";

export async function assignMcpServer(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: { botId: string; serverId: string },
) {
  const [bot, server] = await Promise.all([
    assertEditableBotInSpace(tx, actor, input.botId, { ignorePrivateMode: true }),
    tx.mcpServer.findFirst({
      where: {
        id: input.serverId,
        ...personalOrOrganizationItemIn(actor),
        enabled: true,
      },
      select: { id: true, installId: true, organizationId: true },
    }),
  ]);
  if (!server) throw new IsolationError();
  await assertMcpConnectionAllowed(tx, actor, server);
  const owner = { botId: bot.id, serverId: server.id, userId: actor.userId };
  return tx.botMcpServer.upsert({
    where: { botId_serverId_userId: owner },
    create: { ...owner, spaceId: actor.spaceId },
    update: {},
  });
}

export class AppCardChangedError extends ClientError {
  constructor() {
    super("CONFLICT", "This account or connection card changed. Ask for a new connection card.");
  }
}

/** Chat access suffices to use an existing grant. Only a new assignment edits the bot. */
export async function ensureAppServerAccess(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: { botId: string; serverId: string; revision: number },
) {
  const server = await tx.mcpServer.findFirst({
    where: {
      id: input.serverId,
      revision: input.revision,
      ...personalOrOrganizationItemIn(actor),
      enabled: true,
    },
    select: {
      id: true,
      installId: true,
      organizationId: true,
      allBots: true,
      assignments: {
        where: { botId: input.botId, userId: actor.userId, spaceId: actor.spaceId },
        select: { id: true },
        take: 1,
      },
    },
  });
  if (!server) throw new AppCardChangedError();
  await assertMcpConnectionAllowed(tx, actor, server);
  if (!server.allBots && !server.assignments.length) await assignMcpServer(tx, actor, input);
}
