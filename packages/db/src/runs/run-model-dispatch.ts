import type { PrismaClient } from "../database/client.js";

interface PinnedDispatch {
  runId: string;
  spaceId: string;
  userId: string;
  workerId: string;
  fence: number;
  provider: string;
  modelId: string;
  credentialId: string;
}

/**
 * Reserve the single outbound call for an already authorized, pinned text run.
 * The caller validates runtime opt-in and the current credential before this step.
 * Call on the root client and wait for commit before sending. A spent slot is
 * never replayed, even when no provider response or dispatch is known.
 */
export async function reserveRunModelDispatch(
  db: PrismaClient,
  pin: PinnedDispatch,
): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ runId: string }>>`
    WITH locked AS MATERIALIZED (
      SELECT "id", "leaseExpiresAt"
      FROM "runs"
      WHERE "id" = ${pin.runId} AND "spaceId" = ${pin.spaceId} AND "userId" = ${pin.userId}
        AND "status" = 'running' AND "leaseOwner" = ${pin.workerId}
        AND "leaseFence" = ${pin.fence}
        AND "modelPinned" = TRUE AND "modelProvider" = ${pin.provider}
        AND "modelId" = ${pin.modelId} AND "modelCredentialId" = ${pin.credentialId}
      FOR UPDATE
    )
    INSERT INTO "run_model_dispatches" ("runId")
    SELECT "id" FROM locked
    WHERE "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT ("runId") DO NOTHING
    RETURNING "runId"
  `;
  return rows.length === 1;
}
