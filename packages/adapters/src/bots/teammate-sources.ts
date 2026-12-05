import type { PrismaClient } from "@rakazo/db";
import { personalOrOrganizationItemIn } from "@rakazo/db";

/**
 * The Space's other bots a run can message, oldest first, each with the sources it is
 * connected to.
 */
export async function loadTeammates(
  prisma: Pick<PrismaClient, "bot" | "botMcpServer" | "mcpServer">,
  scope: { spaceId: string; userId: string },
  selfId: string,
  limit: number,
) {
  const bots = await prisma.bot.findMany({
    where: {
      spaceId: scope.spaceId,
      archivedAt: null,
      id: { not: selfId },
      thread: { isNot: null },
    },
    select: { id: true, name: true, description: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
  const sources = await teammateSources(
    prisma,
    scope,
    bots.map((bot) => bot.id),
  );
  return bots.map((bot) => ({ ...bot, sources: sources.get(bot.id) }));
}

/**
 * The names of the MCP servers each teammate can use, so the teammate directory shows what a
 * bot can reach as well as what it is for. Only servers this person may use in this Space count:
 * their own and their organization's that are enabled, assigned to the teammate or open to every
 * bot. Names only: no endpoint, header, argument or secret is read.
 */
export async function teammateSources(
  prisma: Pick<PrismaClient, "botMcpServer" | "mcpServer">,
  scope: { spaceId: string; userId: string },
  botIds: readonly string[],
): Promise<Map<string, string[]>> {
  const sources = new Map<string, string[]>();
  if (botIds.length === 0) return sources;
  const usable = { enabled: true, ...personalOrOrganizationItemIn(scope) };
  const [assigned, shared] = await Promise.all([
    prisma.botMcpServer.findMany({
      where: { ...scope, botId: { in: [...botIds] }, server: usable },
      select: { botId: true, server: { select: { name: true } } },
    }),
    prisma.mcpServer.findMany({
      where: { ...usable, allBots: true },
      select: { name: true },
    }),
  ]);
  const add = (botId: string, name: string) => {
    const names = sources.get(botId) ?? [];
    if (!names.includes(name)) names.push(name);
    sources.set(botId, names);
  };
  for (const { botId, server } of assigned) add(botId, server.name);
  for (const botId of botIds) for (const { name } of shared) add(botId, name);
  for (const names of sources.values()) names.sort((a, b) => a.localeCompare(b));
  return sources;
}
