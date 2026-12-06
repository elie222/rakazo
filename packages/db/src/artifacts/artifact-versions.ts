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
    name: string;
  },
): Promise<{ rootArtifactId: string | null; version: number }> {
  const name = storedArtifactName(params.name);
  const groupId = params.groupId ?? null;
  const groupFilter =
    groupId !== null ? Prisma.sql`"groupId" = ${groupId}` : Prisma.sql`"groupId" IS NULL`;
  // Literal case-insensitive equality: Prisma's insensitive `equals` compiles to ILIKE, where `_`
  // and `%` act as wildcards and can merge distinct filenames into one version family.
  const [previous] = await prisma.$queryRaw<ArtifactVersionRow[]>(Prisma.sql`
    SELECT "id", "rootArtifactId", "version"
    FROM "artifacts"
    WHERE "spaceId" = ${params.spaceId}
      AND "botId" = ${params.botId}
      AND ${groupFilter}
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
    name: string;
  },
  attempt: (db: Prisma.TransactionClient, version: ArtifactVersionWrite) => Promise<T>,
  options?: { timeout?: number },
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < MAX_VERSION_ALLOCATION_ATTEMPTS; i++) {
    try {
      return await prisma.$transaction(async (tx) => {
        await lockArtifactVersionName(tx, params);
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
 * Holds, until the transaction ends, the lock same-name publishes queue on. A family's deletion
 * takes it too, so a publish of that name waits for the deletion and starts a new family.
 */
export async function lockArtifactVersionName(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  params: { spaceId: string; botId: string; groupId?: string | null; name: string },
): Promise<void> {
  const lockPrefix = artifactVersionLockPrefix(params);
  const name = storedArtifactName(params.name);
  // Same database `lower()` case fold as the lookup, so matching names serialize on one lock.
  await tx.$queryRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${lockPrefix} || lower(${name}), 0)
    )::text AS "lock"
  `);
}

// Prefix before the database-folded name, keeping the lock identity aligned with the lookup.
function artifactVersionLockPrefix(params: {
  spaceId: string;
  botId: string;
  groupId?: string | null;
}): string {
  return [params.spaceId, params.botId, params.groupId ?? "", ""].join("\u001f");
}
