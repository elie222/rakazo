import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";

export type RoutineRunHealth = {
  routineId: string;
  name: string;
  runs: number;
  failures: number;
  /** The longest finished run, or null when none has finished. */
  slowestMs: number | null;
};

/**
 * How a member's routines ran in one Space since `since`: runs, failures and the slowest finished
 * run, most failures first. Names only, never a run's input or output.
 */
export function readRoutineRunHealth(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string; botId?: string },
  since: Date,
  limit = 20,
): Promise<RoutineRunHealth[]> {
  // Every statement below is limited to the member's own runs in this Space.
  return runAsSystem("a member's routine runs", () =>
    prisma.$queryRaw<RoutineRunHealth[]>(Prisma.sql`
      SELECT ro.id AS "routineId", ro.name, COUNT(*)::int AS runs,
        (COUNT(*) FILTER (WHERE r.status = 'failed'))::int AS failures,
        MAX(EXTRACT(EPOCH FROM (r."completedAt" - r."startedAt")) * 1000)::double precision AS "slowestMs"
      FROM runs r
      JOIN routines ro ON ro.id = r."routineId" AND ro."spaceId" = ${scope.spaceId}
      WHERE r."spaceId" = ${scope.spaceId} AND r."userId" = ${scope.userId}
        AND r."createdAt" >= ${since}::timestamp(3)
        ${scope.botId ? Prisma.sql`AND r."botId" = ${scope.botId}` : Prisma.empty}
      GROUP BY ro.id, ro.name
      ORDER BY failures DESC, runs DESC, ro.id
      LIMIT ${limit}
    `),
  );
}
