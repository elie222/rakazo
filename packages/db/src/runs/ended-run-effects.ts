import type { PrismaClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";

/** Long enough to tell what a stopped helper had done, and for a call in flight to settle. */
const KEEP_AFTER_RUN_MS = 60 * 60 * 1000;
/** Rows one statement clears, so a large backlog never holds locks for long. */
const BATCH_SIZE = 200;

/**
 * Clears what tool calls sent and got back once their run has been over for an hour. The row, its
 * status and its idempotency key stay, so a repeated call is still recognised. A late result is
 * cleared by the next pass. Media jobs are left alone: they finish, and are read, after their run.
 */
export async function clearEndedRunEffects(prisma: PrismaClient, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - KEEP_AFTER_RUN_MS);
  let cleared = 0;
  let after = "";
  for (;;) {
    const batch = await runAsSystem(
      "clear ended runs' tool requests and results",
      () => prisma.$queryRaw<Array<{ last: string }>>`
      WITH due AS MATERIALIZED (
        SELECT e.id FROM external_effects e
        JOIN runs r ON r.id = e."runId"
        WHERE e.kind <> 'media_generation_job' AND (e.request <> '{}'::jsonb OR e.result IS NOT NULL)
          AND r.status IN ('completed', 'failed', 'cancelled')
          AND COALESCE(r."completedAt", r."updatedAt") < ${cutoff}::timestamp(3)
          AND e.id > ${after}
        ORDER BY e.id LIMIT ${BATCH_SIZE}
      ), phone_copies AS (
        DELETE FROM device_invocations d USING due WHERE d."effectId" = due.id
      )
      UPDATE external_effects e
      SET request = '{}'::jsonb, result = NULL, "approvedEmailRecipients" = '{}', "reviewReason" = NULL
      FROM due WHERE e.id = due.id
      RETURNING (SELECT max(id) FROM due) AS last`,
    );
    cleared += batch.length;
    const last = batch[0]?.last;
    if (!last || batch.length < BATCH_SIZE) return cleared;
    // Going on from here keeps a large backlog from rereading the rows already cleared.
    after = last;
  }
}
