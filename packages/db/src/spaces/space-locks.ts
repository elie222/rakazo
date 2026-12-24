import type { Prisma } from "../database/client.js";
import { Prisma as PrismaNamespace } from "../database/client.js";

/**
 * Acquires the Space's shared deletion lock and confirms the Space is neither deleting nor paused
 * in a single round trip. Falls back to `space.findUnique` for minimal unit-test mocks.
 */
export async function spaceTakesWork(
  tx: Prisma.TransactionClient,
  spaceId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<
    Array<{ id: string | null; deletingAt: Date | null; pausedAt: Date | null }>
  >(PrismaNamespace.sql`
    WITH lock AS MATERIALIZED (
      SELECT pg_advisory_xact_lock_shared(hashtextextended(${spaceId}, 0)) AS ok
    )
    SELECT s.id, s."deletingAt", s."pausedAt"
    FROM lock
    LEFT JOIN "spaces" s ON s.id = ${spaceId}
  `);
  if (Array.isArray(rows) && rows[0] && "deletingAt" in rows[0]) {
    return Boolean(rows[0].id) && !rows[0].deletingAt && !rows[0].pausedAt;
  }
  const space = await tx.space.findUnique({
    where: { id: spaceId },
    select: { deletingAt: true, pausedAt: true },
  });
  return !space?.deletingAt && !space?.pausedAt;
}
