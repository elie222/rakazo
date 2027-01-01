import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { ensureUnifiedPlanAllowance } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { applyAccessGrants } from "../auth/access-grants.js";

/** Fires the post-credit-addition hook without failing the billing call. */
export async function notifyCreditsAdded(
  organizationId: string,
  onCreditsAdded?: (organizationId: string) => Promise<void> | void,
): Promise<void> {
  if (onCreditsAdded) {
    await bestEffort("resume paused routines", Promise.resolve(onCreditsAdded(organizationId)));
  }
}

/** Applies pending grants and unified monthly allowance, notifying when new credits arrive. */
export async function refreshOrganizationCredits(
  prisma: PrismaClient,
  actor: Actor,
  organizationId: string,
  options: {
    isOwner: boolean;
    managedModelsAvailable?: boolean;
    onCreditsAdded?: (organizationId: string) => Promise<void> | void;
  },
): Promise<void> {
  const granted =
    options.isOwner &&
    (await applyAccessGrants(prisma, { ...actor, organizationId }).catch((error) => {
      getLogger().error("access grant failed", error);
      return false;
    }));
  const renewed =
    options.managedModelsAvailable !== false &&
    (await ensureUnifiedPlanAllowance(prisma, organizationId));
  if (granted || renewed) await notifyCreditsAdded(organizationId, options.onCreditsAdded);
}
