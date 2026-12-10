import type { SpacePolicy } from "@rakazo/contracts";
import { NO_SPACE_POLICY } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";

/** The Space's policy; a Space without one has none of its limits. */
export async function readSpacePolicy(
  db: Pick<PrismaClient, "spacePolicy">,
  spaceId: string,
): Promise<SpacePolicy> {
  const row = await db.spacePolicy.findUnique({ where: { spaceId } });
  if (!row) return NO_SPACE_POLICY;
  return {
    model:
      row.modelProvider && row.modelId
        ? { provider: row.modelProvider, modelId: row.modelId }
        : null,
    membersCreateBots: row.membersCreateBots,
    membersChangeBots: row.membersChangeBots,
    allowedTools: row.restrictTools ? row.allowedTools : null,
  };
}

/**
 * Holds the Space's policy for the rest of the transaction: a write it limits shares the lock,
 * so it checks and commits either wholly before a policy save or wholly after it.
 */
export async function lockSpacePolicy(
  tx: Pick<PrismaClient, "$queryRaw">,
  spaceId: string,
  change = false,
) {
  const key = `space-policy:${spaceId}`;
  await (change
    ? tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text AS "lock"`
    : tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))::text AS "lock"`);
}
