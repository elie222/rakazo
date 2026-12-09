import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";

type RoutineRunHealth = {
  /** Null for the runs of routines since deleted, kept together under no name. */
  routineId: string | null;
  name: string | null;
  runs: number;
  failures: number;
  /** The longest finished run, or null when none has finished. */
  slowestMs: number | null;
};

/**
 * How a member's routines ran in one Space since `since`: runs, failures (cancelled ones included)
 * and the slowest run that ended on its own, most failures first, at most `limit` of them. Names only, never a run's input or output.
 */
export async function readRoutineRunHealth(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string; botId?: string },
  since: Date,
  limit = 20,
): Promise<{ routines: RoutineRunHealth[]; complete: boolean }> {
  // Every statement below is limited to the member's own runs in this Space.
  const rows = await runAsSystem("a member's routine runs", () =>
    prisma.$queryRaw<RoutineRunHealth[]>(Prisma.sql`
      SELECT ro.id AS "routineId", ro.name, COUNT(*)::int AS runs,
        -- A cancelled run, the stuck-work expiry's included, is waste the owner should see.
        (COUNT(*) FILTER (WHERE r.status IN ('failed', 'cancelled')))::int AS failures,
        -- A cancelled run's time measures waiting, not work, so only runs that ended on their own count.
        MAX(EXTRACT(EPOCH FROM (r."completedAt" - r."startedAt")) * 1000)
          FILTER (WHERE r.status IN ('completed', 'failed'))::double precision AS "slowestMs"
      FROM runs r
      -- Deleting a routine clears its runs' routineId, so those keep only the trigger.
      LEFT JOIN routines ro ON ro.id = r."routineId" AND ro."spaceId" = ${scope.spaceId}
      WHERE r."spaceId" = ${scope.spaceId} AND r."userId" = ${scope.userId}
        AND (r."routineId" IS NOT NULL OR r.trigger = 'routine')
        AND COALESCE(r."startedAt", r."createdAt") >= ${since}::timestamp(3)
        ${scope.botId ? Prisma.sql`AND r."botId" = ${scope.botId}` : Prisma.empty}
      GROUP BY ro.id, ro.name
      ORDER BY failures DESC, runs DESC, ro.id
      LIMIT ${limit + 1}
    `),
  );
  return { routines: rows.slice(0, limit), complete: rows.length <= limit };
}
