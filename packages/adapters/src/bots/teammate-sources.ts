import type { PrismaClient } from "@rakazo/db";
import { personalOrOrganizationItemIn } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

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
  // Source names only enrich the directory; a lookup failure must not block the turn.
  const sources = await teammateSources(
    prisma,
    scope,
    bots.map((bot) => bot.id),
  ).catch((error: unknown) => {
    getLogger().warn("teammate source lookup failed; directory will omit connected sources", {
      spaceId: scope.spaceId,
      error,
    });
    return new Map<string, string[]>();
  });
  return bots.map((bot) => ({ ...bot, sources: sources.get(bot.id) }));
}

type SourceServer = { id: string; name: string; slug: string; organizationId: string | null };

function assignmentPermitsTools(assignment: { allowAllTools: boolean; allowedTools: unknown }) {
  return (
    assignment.allowAllTools ||
    (Array.isArray(assignment.allowedTools) &&
      assignment.allowedTools.some((name) => typeof name === "string"))
  );
}

/** A member's own server keeps a slug the organization's server also uses, as discovery does. */
function withoutOrgSlugCollisions<T extends { slug: string; organizationId: string | null }>(
  servers: T[],
) {
  const ownSlugs = new Set(
    servers.filter((server) => !server.organizationId).map((server) => server.slug),
  );
  return servers.filter((server) => !server.organizationId || !ownSlugs.has(server.slug));
}

const serverSelect = { id: true, name: true, slug: true, organizationId: true } as const;

/**
 * The names of the MCP servers each teammate can use, so the teammate directory shows what a
 * bot can reach as well as what it is for. Only servers this person may use in this Space count:
 * their own and their organization's that are enabled, assigned to the teammate or open to every
 * bot. An assignment that permits no tools is omitted, and an organization server whose slug
 * matches a personal one is omitted, matching discovery. Names only: no endpoint, header,
 * argument or secret is read.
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
      select: {
        botId: true,
        allowAllTools: true,
        allowedTools: true,
        server: { select: serverSelect },
      },
    }),
    prisma.mcpServer.findMany({
      where: { ...usable, allBots: true },
      select: serverSelect,
    }),
  ]);
  const assignedIds = new Map<string, Set<string>>();
  const assignedServers = new Map<string, SourceServer[]>();
  for (const { botId, server, ...assignment } of assigned) {
    const ids = assignedIds.get(botId) ?? new Set<string>();
    ids.add(server.id);
    assignedIds.set(botId, ids);
    if (!assignmentPermitsTools(assignment)) continue;
    const list = assignedServers.get(botId) ?? [];
    list.push(server);
    assignedServers.set(botId, list);
  }
  const add = (botId: string, name: string) => {
    const names = sources.get(botId) ?? [];
    if (!names.includes(name)) names.push(name);
    sources.set(botId, names);
  };
  for (const botId of botIds) {
    const assignedToBot = assignedIds.get(botId) ?? new Set<string>();
    const servers = withoutOrgSlugCollisions([
      ...(assignedServers.get(botId) ?? []),
      ...shared.filter((server) => !assignedToBot.has(server.id)),
    ]);
    for (const { name } of servers) add(botId, name);
  }
  for (const names of sources.values()) names.sort((a, b) => a.localeCompare(b));
  return sources;
}
