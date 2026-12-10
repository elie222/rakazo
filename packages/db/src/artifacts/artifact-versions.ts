import { MCP_APP_MIME_TYPE, STEP_SCREENSHOT_MIME_TYPES } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { storedText } from "../database/text-sanitization.js";

/**
 * Files people and bots see. An MCP app's HTML is kept as an artifact only for its chat card, and
 * a reply's kept screenshot only for the bot's later turns.
 */
export const HIDDEN_ARTIFACT_MIME_TYPES = [MCP_APP_MIME_TYPE, ...STEP_SCREENSHOT_MIME_TYPES];
export const LISTED_ARTIFACT = {
  mimeType: { notIn: HIDDEN_ARTIFACT_MIME_TYPES },
} satisfies Prisma.ArtifactWhereInput;

/**
 * The name as its row stores it: the write repairs it, and the lock and the lookup go by that.
 */
function storedArtifactName(name: string): string {
  return storedText(name, "name");
}

type ArtifactVersionRow = {
  id: string;
  rootArtifactId: string | null;
  version: number;
};

export async function resolveNextArtifactVersion(
  prisma: Pick<PrismaClient, "$queryRaw">,
  params: {
    spaceId: string;
    botId: string;
    groupId?: string | null;
    memberUserId?: string | null;
    name: string;
  },
): Promise<{ rootArtifactId: string | null; version: number }> {
  const name = storedArtifactName(params.name);
  const groupId = params.groupId ?? null;
  const groupFilter =
    groupId !== null ? Prisma.sql`"groupId" = ${groupId}` : Prisma.sql`"groupId" IS NULL`;
  // Each member's private files are their own families, apart from shared ones and each other's.
  const memberUserId = params.memberUserId ?? null;
  const memberFilter =
    memberUserId !== null
      ? Prisma.sql`"memberUserId" = ${memberUserId}`
      : Prisma.sql`"memberUserId" IS NULL`;
  // Literal case-insensitive equality: Prisma's insensitive `equals` compiles to ILIKE, where `_`
  // and `%` act as wildcards and can merge distinct filenames into one version family.
  const [previous] = await prisma.$queryRaw<ArtifactVersionRow[]>(Prisma.sql`
    SELECT "id", "rootArtifactId", "version"
    FROM "artifacts"
    WHERE "spaceId" = ${params.spaceId}
      AND "botId" = ${params.botId}
      AND ${groupFilter}
      AND ${memberFilter}
      AND lower("name") = lower(${name})
      AND "standalone" = false
      AND "mimeType" NOT IN (${Prisma.join(HIDDEN_ARTIFACT_MIME_TYPES)})
    ORDER BY "version" DESC, "createdAt" DESC
    LIMIT 1
  `);
  if (!previous) return { rootArtifactId: null, version: 1 };
  return {
    rootArtifactId: previous.rootArtifactId ?? previous.id,
    version: previous.version + 1,
  };
}

const MAX_VERSION_ALLOCATION_ATTEMPTS = 5;

type ArtifactVersionWrite = {
  rootArtifactId: string | null;
  version: number;
};

// A family is the space's: any member's same-name publish is its next version.
// Advisory lock queues same-name publishes; retry a unique family-version clash.
export async function withResolvedArtifactVersion<T>(
  prisma: Pick<PrismaClient, "$transaction">,
  params: {
    spaceId: string;
    botId: string;
    groupId?: string | null;
    memberUserId?: string | null;
    name: string;
  },
  attempt: (db: Prisma.TransactionClient, version: ArtifactVersionWrite) => Promise<T>,
  options?: { timeout?: number },
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < MAX_VERSION_ALLOCATION_ATTEMPTS; i++) {
    try {
      return await prisma.$transaction(async (tx) => {
        await lockArtifactVersion(tx, params);
        const version = await resolveNextArtifactVersion(tx, params);
        return await attempt(tx, version);
      }, options);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * The same lock a same-name publish takes, so a delete can hold the family still while it
 * checks who owns every version. Matching names share one lock via the database's `lower()`.
 */
export async function lockArtifactVersion(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  params: {
    spaceId: string;
    botId: string;
    groupId?: string | null;
    name: string;
  },
): Promise<void> {
  const name = storedArtifactName(params.name);
  await tx.$queryRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${artifactVersionLockPrefix(params)} || lower(${name}), 0)
    )::text AS "lock"
  `);
}

/** Identity of that lock, so callers can lock each distinct name once and in a stable order. */
export function artifactVersionLockIdentity(params: {
  spaceId: string;
  botId: string;
  groupId?: string | null;
  name: string;
}): string {
  return `${artifactVersionLockPrefix(params)}\u001f${storedArtifactName(params.name).toLowerCase()}`;
}

// Prefix before the database-folded name, keeping the lock identity aligned with the lookup.
function artifactVersionLockPrefix(params: {
  spaceId: string;
  botId: string;
  groupId?: string | null;
  memberUserId?: string | null;
}): string {
  // A shared family keeps the key the previous release takes, so both serialize on one lock.
  const member = params.memberUserId ? [params.memberUserId] : [];
  return [params.spaceId, params.botId, params.groupId ?? "", ...member, ""].join("\u001f");
}
