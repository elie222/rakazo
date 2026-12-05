import type { PrismaClient } from "@rakazo/db";
import { HIDDEN_ARTIFACT_MIME_TYPES, runAsSystem } from "@rakazo/db";

const HIDDEN_MIME_TYPES = new Set<string>(HIDDEN_ARTIFACT_MIME_TYPES);
const FAMILY_BATCH = 500;

export type StorageBreakdownRow = {
  id: string;
  rootArtifactId: string | null;
  name: string;
  size: number;
  botId: string | null;
  mimeType: string;
  spaceId: string;
};

/**
 * Groups a person's files by bot and by family (a file and its versions), largest first.
 * Screenshots, chat cards, files in a Space they have left, and families other people also
 * have versions of stay out of the deletable list. Their bytes are reported separately so the
 * totals still add up, and a delete is not offered for something it cannot remove on its own.
 */
export function buildStorageBreakdown(
  rows: ReadonlyArray<StorageBreakdownRow>,
  bots: ReadonlyArray<{ id: string; name: string }>,
  homeBytes: number,
  options: {
    sharedFamilies?: ReadonlySet<string>;
    memberSpaces?: ReadonlySet<string>;
  } = {},
) {
  const names = new Map(bots.map((bot) => [bot.id, bot.name]));
  const sharedFamilies = options.sharedFamilies ?? new Set<string>();
  const memberSpaces = options.memberSpaces;
  const byBot = new Map<string | null, { bytes: number; files: number }>();
  const families = new Map<
    string,
    { id: string; name: string; botId: string | null; bytes: number; versions: number }
  >();
  let keptBytes = 0;
  let sharedBytes = 0;
  for (const row of rows) {
    const familyId = row.rootArtifactId ?? row.id;
    const inSpace = memberSpaces === undefined || memberSpaces.has(row.spaceId);
    if (!inSpace || HIDDEN_MIME_TYPES.has(row.mimeType)) {
      keptBytes += row.size;
      continue;
    }
    if (sharedFamilies.has(familyId)) {
      sharedBytes += row.size;
      continue;
    }
    const bot = byBot.get(row.botId) ?? { bytes: 0, files: 0 };
    bot.bytes += row.size;
    bot.files += 1;
    byBot.set(row.botId, bot);
    const family = families.get(familyId) ?? {
      id: familyId,
      name: row.name,
      botId: row.botId,
      bytes: 0,
      versions: 0,
    };
    family.bytes += row.size;
    family.versions += 1;
    if (!row.rootArtifactId) family.name = row.name;
    families.set(familyId, family);
  }
  return {
    homeBytes,
    keptBytes,
    sharedBytes,
    bots: [...byBot.entries()]
      .map(([botId, value]) => ({
        botId,
        name: botId ? (names.get(botId) ?? null) : null,
        ...value,
      }))
      .sort((a, b) => b.bytes - a.bytes),
    files: [...families.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 50),
  };
}

/**
 * One person's files across every Space, read as the system because a request sees only the
 * Space it was opened in and Settings names none. Homes count only while a stored revision
 * exists. Families another person has a version of are not offered for deletion.
 */
export async function loadUserStorageBreakdown(
  prisma: Pick<PrismaClient, "artifact" | "computer" | "spaceMember" | "bot">,
  userId: string,
) {
  return runAsSystem("list one person's stored files for the storage manager", async () => {
    const [rows, home, memberships] = await Promise.all([
      prisma.artifact.findMany({
        where: { userId },
        select: {
          id: true,
          rootArtifactId: true,
          name: true,
          size: true,
          botId: true,
          mimeType: true,
          spaceId: true,
        },
      }),
      prisma.computer.aggregate({
        where: { userId, homeStorageId: { not: null }, homeStorageRevision: { not: null } },
        _sum: { homeStorageBytes: true },
      }),
      prisma.spaceMember.findMany({ where: { userId }, select: { spaceId: true } }),
    ]);
    const memberSpaces = new Set(memberships.map((membership) => membership.spaceId));
    const familyIds = [...new Set(rows.map((row) => row.rootArtifactId ?? row.id))];
    const sharedFamilies = new Set<string>();
    for (let start = 0; start < familyIds.length; start += FAMILY_BATCH) {
      const batch = familyIds.slice(start, start + FAMILY_BATCH);
      const others = await prisma.artifact.findMany({
        where: {
          userId: { not: userId },
          OR: [{ id: { in: batch } }, { rootArtifactId: { in: batch } }],
        },
        select: { id: true, rootArtifactId: true },
      });
      for (const row of others) sharedFamilies.add(row.rootArtifactId ?? row.id);
    }
    const botIds = [
      ...new Set(
        rows.flatMap((row) => (row.botId && memberSpaces.has(row.spaceId) ? [row.botId] : [])),
      ),
    ];
    const bots =
      botIds.length === 0
        ? []
        : await prisma.bot.findMany({
            where: { id: { in: botIds }, spaceId: { in: [...memberSpaces] } },
            select: { id: true, name: true },
          });
    return buildStorageBreakdown(rows, bots, Number(home._sum.homeStorageBytes ?? 0n), {
      sharedFamilies,
      memberSpaces,
    });
  });
}
