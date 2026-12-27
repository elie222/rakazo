import type { BillingSubscriptionSnapshot, ProductAnalytics } from "@rakazo/adapter-kit";
import type { BillingAccount, PrismaClient } from "@rakazo/db";
import {
  ensureUnifiedPlanAllowance,
  grantModelCredit,
  modelCreditGrantId,
  organizationOwnerId,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { subscriptionStarted } from "./byok-terms.js";

export async function activateByokPlan(
  {
    prisma,
    analytics,
    managedModelsAvailable,
  }: {
    prisma: PrismaClient;
    analytics?: ProductAnalytics;
    managedModelsAvailable?: boolean;
  },
  previous: BillingAccount,
  live: BillingSubscriptionSnapshot,
) {
  const { organizationId } = previous;
  const { subscriptionId } = live;
  const trial =
    live.status === "trialing" && !live.creditAmountCents && managedModelsAvailable !== false;
  const started = subscriptionStarted(previous, live);
  if (live.status === "active" && !live.creditAmountCents && managedModelsAvailable !== false) {
    await ensureUnifiedPlanAllowance(prisma, organizationId);
  }
  if (!started && !trial) return;
  // A repeated sync can repair an interrupted activation or an old checkout that
  // cleared funding. Leave a later credit purchase or pending checkout alone.
  await prisma.modelCreditAccount.updateMany({
    where: {
      organizationId,
      organization: { billing: { subscriptionId, status: live.status } },
      ...(!started && { mode: null, pendingCreditCheckout: false }),
    },
    data: { mode: "byok", pendingCreditCheckout: false },
  });
  if (!trial) return;
  // Avoid locking the wallet again on subsequent webhooks. The grant itself
  // serializes concurrent attempts and checks the current trial under lock.
  if (
    await prisma.modelCreditEntry.findUnique({
      where: { source: modelCreditGrantId(organizationId) },
      select: { id: true },
    })
  )
    return;
  const ownerUserId = await organizationOwnerId(prisma, organizationId);
  if (!ownerUserId) return;
  const grant = await grantModelCredit(prisma, {
    organizationId,
    ownerUserId,
    trialSubscriptionId: subscriptionId,
  });
  if (grant === "granted") {
    try {
      analytics?.capture(ownerUserId, { name: "model_credit_granted" });
    } catch (error) {
      getLogger().warn("starter credit analytics failed", { error });
    }
  }
}
