import { createHash } from "node:crypto";
import {
  AI_DISCLOSURE_VERSION,
  aiRecipientKeyInput,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
import { currentDbContext } from "../database/row-security.js";

interface PinnedDispatch {
  runId: string;
  spaceId: string;
  userId: string;
  workerId: string;
  fence: number;
  provider: string;
  modelId: string;
  credentialId: string;
  secretId: string;
}

/**
 * Reserve the single outbound call for an already authorized, pinned text run.
 * The caller validates opt-in and loads the exact built-in API-key secret before this step.
 * Built-in endpoints only: configurable endpoints need consent for the exact endpoint.
 * The key reference changes on ordinary API-key replacement; this is not an OAuth fence.
 * Call on the root client and wait for commit before sending. A spent slot is
 * never replayed, even when no provider response or dispatch is known.
 */
export async function reserveRunModelDispatch(
  db: PrismaClient,
  pin: PinnedDispatch,
): Promise<boolean> {
  const context = currentDbContext();
  if (
    context?.kind !== "tenant" ||
    context.userId !== pin.userId ||
    context.spaceId !== pin.spaceId ||
    pin.provider === OPENAI_COMPATIBLE_PROVIDER_ID ||
    pin.provider === "local"
  )
    return false;
  const recipientKey = createHash("sha256")
    .update(aiRecipientKeyInput("model", pin.provider))
    .digest("hex");
  const rows = await db.$queryRaw<Array<{ runId: string }>>`
    WITH consent AS MATERIALIZED (
      SELECT "recipientKey"
      FROM "ai_data_consents"
      WHERE "userId" = ${pin.userId} AND "spaceId" = ${pin.spaceId}
        AND "recipientKey" = ${recipientKey} AND "version" = ${AI_DISCLOSURE_VERSION}
      FOR SHARE
    ), credential AS MATERIALIZED (
      SELECT c."id"
      FROM consent CROSS JOIN "user_model_credentials" c
      JOIN "secrets" s ON s."id" = c."secretId"
      WHERE c."id" = ${pin.credentialId} AND c."userId" = ${pin.userId}
        AND c."provider" = ${pin.provider} AND c."secretId" = ${pin.secretId}
        AND s."userId" = c."userId" AND s."spaceId" IS NULL AND s."kind" = 'model'
      FOR SHARE OF c, s
    ), locked AS MATERIALIZED (
      SELECT r."id", r."leaseExpiresAt"
      FROM credential JOIN "runs" r ON r."modelCredentialId" = credential."id"
      WHERE r."id" = ${pin.runId} AND "spaceId" = ${pin.spaceId} AND "userId" = ${pin.userId}
        AND "status" = 'running' AND "leaseOwner" = ${pin.workerId}
        AND "leaseFence" = ${pin.fence}
        AND "modelPinned" = TRUE AND "modelProvider" = ${pin.provider}
        AND "modelId" = ${pin.modelId}
      FOR UPDATE OF r
    )
    INSERT INTO "run_model_dispatches" ("runId")
    SELECT "id" FROM locked
    WHERE "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT ("runId") DO NOTHING
    RETURNING "runId"
  `;
  return rows.length === 1;
}
