import type { Actor } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, ClientError } from "@rakazo/core";
import { personalOrganizationSlug } from "../account/bootstrap-user.js";
import type { Bot, McpServer, Prisma } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
import { runAsSystemInTransaction } from "../database/row-security.js";

type ChatPin = Pick<Bot, "externalChatId" | "externalChatRevision">;

export type ExternalChatChange = {
  id: string;
  revision: number;
  lockAssignments: (tx: Prisma.TransactionClient) => Promise<unknown>;
  verify: (
    tx: Prisma.TransactionClient,
    scope: Pick<Actor, "spaceId" | "userId"> & {
      botId: string;
      serverId: string;
      revision: number;
      mode: "direct";
    },
  ) => Promise<Pick<McpServer, "id" | "revision">>;
} | null;

export function assertAssistantChatUnshared(bot: Partial<ChatPin>) {
  if (bot.externalChatId != null || bot.externalChatRevision != null) {
    throw new ClientError("CONFLICT", "Disconnect the assistant chat before sharing this bot.");
  }
}

export async function lockAssistantChatServers(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  change: ExternalChatChange,
) {
  const { spaceId, userId } = actor;
  const current = await tx.bot.findFirst({
    where: { id: botId, spaceId, userId },
    select: { externalChatId: true },
  });
  if (!current) return;
  const serverIds = [current.externalChatId, change?.id ?? null].filter((id) => id !== null);
  if (serverIds.length) {
    const servers = await tx.mcpServer.findMany({
      where: { id: { in: serverIds }, spaceId, userId, organizationId: null },
      select: { id: true },
    });
    await lockRows(tx, { mcp_servers: servers.map(({ id }) => id) });
  }
}

export async function updateBotExternalChat(
  tx: Prisma.TransactionClient,
  options: {
    actor?: Pick<Actor, "spaceId" | "userId">;
    spaceId: string;
    botId: string;
    bot: Pick<Bot, "userId" | "conversationMode"> & ChatPin;
    change: ExternalChatChange;
  },
): Promise<ChatPin> {
  const { actor, spaceId, botId, bot, change } = options;
  if (!actor || actor.spaceId !== spaceId || actor.userId !== bot.userId) {
    throw new ClientError("FORBIDDEN", "Only the bot's owner can change its assistant chat.");
  }
  const { userId } = actor;
  if (change) {
    const eligible = await tx.bot.findFirst({
      where: {
        id: botId,
        userId,
        spaceId,
        archivedAt: null,
        conversationMode: "private",
        members: { none: { userId: { not: userId } } },
        groupMembers: { none: {} },
        space: {
          isDefault: true,
          createdByUserId: userId,
          organization: { slug: personalOrganizationSlug(userId) },
        },
      },
      select: { id: true },
    });
    if (!eligible) {
      throw new ClientError(
        "CONFLICT",
        "Choose an unshared private bot in your personal space for the assistant chat.",
      );
    }
  }

  const active = await runAsSystemInTransaction(
    tx,
    "find active runs before changing an assistant chat",
    () =>
      tx.run.findFirst({
        where: { botId, spaceId, status: { in: [...ACTIVE_RUN_STATUSES] } },
        select: { id: true },
      }),
  );
  if (active) {
    throw new ClientError(
      "CONFLICT",
      "Wait for this bot to finish before changing its assistant chat.",
    );
  }

  if (change) {
    const assignment = await tx.botMcpServer.findFirst({
      where: { botId, spaceId, userId, serverId: change.id },
      select: { id: true },
    });
    await lockRows(tx, { bot_mcp_servers: assignment?.id }, { mode: "share" });
  }
  const server =
    change &&
    (await change.verify(tx, {
      spaceId,
      userId,
      botId,
      serverId: change.id,
      revision: change.revision,
      mode: "direct",
    }));
  if (server) {
    const attached = await tx.bot.findFirst({
      where: { externalChatId: server.id, id: { not: botId } },
      select: { id: true },
    });
    if (attached) {
      throw new ClientError("CONFLICT", "This assistant connection is already linked to a bot.");
    }
  }
  if (bot.externalChatId && bot.externalChatRevision != null && bot.externalChatId !== server?.id) {
    await tx.mcpServer.updateMany({
      where: {
        id: bot.externalChatId,
        revision: bot.externalChatRevision,
        spaceId,
        userId,
        organizationId: null,
        installId: null,
        allBots: false,
        allSpaces: false,
      },
      data: { revision: { increment: 1 } },
    });
  }
  return { externalChatId: server?.id ?? null, externalChatRevision: server?.revision ?? null };
}
