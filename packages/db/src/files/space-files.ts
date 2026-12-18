import { escapeSearchWildcards } from "@rakazo/core";
import { HIDDEN_ARTIFACT_MIME_TYPES } from "../artifacts/artifact-versions.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";

type SpaceFileRow = {
  /** The newest version's own id; `familyId` is the file's stable one. */
  id: string;
  familyId: string;
  botId: string | null;
  groupId: string | null;
  runId: string | null;
  name: string;
  description: string | null;
  mimeType: string;
  size: number;
  version: number;
  createdAt: Date;
  versionCount: bigint | number;
};

/**
 * The files a Space lists, one row per file family at its newest version, newest first: what the
 * Artifacts tab shows and what a bot may open. Hidden files (an app's page, a kept screenshot)
 * never appear. The one query both read, so a bot cannot see a file a person could not.
 */
export async function querySpaceFiles(
  db: Pick<PrismaClient, "$queryRaw">,
  input: {
    spaceId: string;
    /** Shared files, plus this member's private ones. */
    viewerUserId: string;
    botId?: string | null;
    madeByBots?: boolean;
    /** Names containing this text, case-insensitively. */
    nameContains?: string;
    /** Versions created up to here, so a paged read keeps one set. */
    asOf: Date;
    /** Extra `AND` clause for which bots' files this person may see. */
    botVisibility?: Prisma.Sql;
    after?: { createdAt: Date; id: string };
    take: number;
  },
): Promise<SpaceFileRow[]> {
  const botFilter = input.botId ? Prisma.sql`AND "botId" = ${input.botId}` : Prisma.empty;
  const nameFilter = input.nameContains
    ? Prisma.sql`AND latest.name ILIKE ${`%${escapeSearchWildcards(input.nameContains)}%`}`
    : Prisma.empty;
  const madeByBotsFilter = input.madeByBots
    ? Prisma.sql`AND (latest."runId" IS NOT NULL OR latest."meetingSessionId" IS NOT NULL)`
    : Prisma.empty;
  const cursorFilter = input.after
    ? Prisma.sql`AND (latest."createdAt", latest.id) < (${input.after.createdAt}, ${input.after.id})`
    : Prisma.empty;
  return db.$queryRaw<SpaceFileRow[]>(Prisma.sql`
    WITH scoped AS (
      SELECT * FROM "artifacts"
      WHERE "spaceId" = ${input.spaceId} ${botFilter}
        AND ("memberUserId" IS NULL OR "memberUserId" = ${input.viewerUserId})
        ${input.botVisibility ?? Prisma.empty}
        AND "createdAt" <= ${input.asOf} AND "mimeType" NOT IN (${Prisma.join(HIDDEN_ARTIFACT_MIME_TYPES)})
    ),
    latest AS (
      SELECT DISTINCT ON (COALESCE("rootArtifactId", id))
        id, "botId", "groupId", "runId", "meetingSessionId", name, description, "mimeType", size, version, "createdAt", "rootArtifactId"
      FROM scoped
      ORDER BY COALESCE("rootArtifactId", id), version DESC
    ),
    counts AS (
      SELECT COALESCE("rootArtifactId", id) AS "familyId", COUNT(*)::int AS "versionCount"
      FROM scoped
      GROUP BY COALESCE("rootArtifactId", id)
    )
    SELECT latest.id, COALESCE(latest."rootArtifactId", latest.id) AS "familyId",
           latest."botId", latest."groupId", latest."runId", latest.name,
           latest.description, latest."mimeType", latest.size, latest.version, latest."createdAt",
           counts."versionCount"
    FROM latest
    JOIN counts ON counts."familyId" = COALESCE(latest."rootArtifactId", latest.id)
    WHERE true ${nameFilter} ${madeByBotsFilter} ${cursorFilter}
    ORDER BY latest."createdAt" DESC, latest.id DESC
    LIMIT ${input.take}
  `);
}
