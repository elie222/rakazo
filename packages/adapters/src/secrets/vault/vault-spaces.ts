import type { Prisma, PrismaClient } from "@autobots/db";

type Client = PrismaClient | Prisma.TransactionClient;

export type AccountVaultBot = {
  id: string;
  name: string;
  color: string;
  avatarSet: string;
  spaceId: string;
  archived: boolean;
};

/**
 * Each Space the member belongs to that uses their account vault, with every bot in it, archived
 * ones included. It reads across Spaces, so the caller runs it as a named system read.
 */
export async function accountVaultSpaces(client: Client, userId: string) {
  const [memberships, ownVaults] = await Promise.all([
    client.spaceMember.findMany({
      where: { userId, space: { deletingAt: null } },
      select: { spaceId: true, space: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    }),
    client.spaceSettingOverride.findMany({
      where: { userId, setting: "credentials" },
      select: { spaceId: true },
    }),
  ]);
  const own = new Set(ownVaults.map((row) => row.spaceId));
  const spaces = memberships.filter((membership) => !own.has(membership.spaceId));
  const bots = await client.bot.findMany({
    where: { spaceId: { in: spaces.map((space) => space.spaceId) } },
    select: { id: true, name: true, color: true, avatarSet: true, spaceId: true, archivedAt: true },
    orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }],
  });
  return spaces.map((space) => ({
    spaceId: space.spaceId,
    name: space.space.name,
    bots: bots
      .filter((bot) => bot.spaceId === space.spaceId)
      .map(
        ({ archivedAt, ...bot }): AccountVaultBot => ({ ...bot, archived: archivedAt !== null }),
      ),
  }));
}

/**
 * Which bots may use each account item across the Spaces that use the account vault: every bot
 * when no Space limits it; otherwise those chosen in each Space that limits it, and every active
 * bot of a Space that doesn't.
 */
export async function itemBotsInEverySpace(
  client: Client,
  userId: string,
  credentialIds: string[],
): Promise<Map<string, { allBots: boolean; botIds: string[] }>> {
  const spaces = await accountVaultSpaces(client, userId);
  const where = {
    userId,
    spaceId: { in: spaces.map((space) => space.spaceId) },
    credentialId: { in: credentialIds },
  };
  const [limits, chosen] = await Promise.all([
    client.vaultCredentialLimit.findMany({ where, select: { credentialId: true, spaceId: true } }),
    client.vaultCredentialBot.findMany({
      where,
      select: { credentialId: true, spaceId: true, botId: true },
    }),
  ]);
  return new Map(
    credentialIds.map((id): [string, { allBots: boolean; botIds: string[] }] => {
      const limited = new Set(
        limits.filter((limit) => limit.credentialId === id).map((limit) => limit.spaceId),
      );
      if (limited.size === 0) return [id, { allBots: true, botIds: [] }];
      const botIds = spaces.flatMap((space) =>
        limited.has(space.spaceId)
          ? chosen
              .filter((entry) => entry.credentialId === id && entry.spaceId === space.spaceId)
              .map((entry) => entry.botId)
          : space.bots.filter((bot) => !bot.archived).map((bot) => bot.id),
      );
      return [id, { allBots: false, botIds }];
    }),
  );
}
