import type { OnboardingChecklistStepId } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { hasBillingAccess } from "./billing.js";
import { prepareCreditLots, syncLotBalance } from "./model-credit-lots.js";
import { creditAccount } from "./model-credits.js";

const MICROS_PER_CENT = 10_000n;

/**
 * One-time ledger source per user and onboarding step. Prefixed with `grant:` so the billing audit
 * trigger classifies it as a grant rather than a customer purchase.
 */
export const onboardingRewardSource = (userId: string, stepId: OnboardingChecklistStepId) =>
  `grant:onboarding:${userId}:${stepId}`;

/** Shared billing eligibility predicate for showing and granting Cloud onboarding rewards. */
export function isOnboardingRewardBillingEligible(
  billing: { status: string | null; cancelAtPeriodEnd: boolean } | null | undefined,
): boolean {
  return Boolean(billing && hasBillingAccess(billing.status) && !billing.cancelAtPeriodEnd);
}

type OnboardingRewardGrant = "granted" | "already-granted" | "ineligible";

/**
 * Grants a one-time Cloud credit reward for completing an onboarding milestone. Idempotent on
 * `(userId, stepId)` across all organizations. Requires an active or trialing billing account.
 */
export async function grantOnboardingReward(
  prisma: PrismaClient,
  target: {
    organizationId: string;
    userId: string;
    stepId: OnboardingChecklistStepId;
    rewardCents: number;
  },
  now = new Date(),
): Promise<OnboardingRewardGrant> {
  const { organizationId, userId, stepId, rewardCents } = target;
  if (!Number.isSafeInteger(rewardCents) || rewardCents <= 0) return "ineligible";
  const id = onboardingRewardSource(userId, stepId);
  await creditAccount(prisma, organizationId);
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "organizationId" FROM model_credit_accounts WHERE "organizationId"=${organizationId} FOR UPDATE`;
      if (await tx.modelCreditEntry.findUnique({ where: { source: id }, select: { id: true } })) {
        return "already-granted";
      }
      await tx.$queryRaw`SELECT "organizationId" FROM billing_accounts WHERE "organizationId"=${organizationId} FOR UPDATE`;
      const organization = await tx.organization.findUnique({
        where: { id: organizationId },
        select: {
          billing: { select: { status: true, cancelAtPeriodEnd: true } },
        },
      });
      if (!isOnboardingRewardBillingEligible(organization?.billing)) {
        return "ineligible";
      }
      const amountMicros = BigInt(rewardCents) * MICROS_PER_CENT;
      const withheldMicros = await prepareCreditLots(tx, organizationId, now);
      await tx.modelCreditEntry.create({
        data: { id, source: id, organizationId, userId, amountMicros },
      });
      await tx.modelCreditAccount.update({
        where: { organizationId },
        data: { balanceMicros: { increment: amountMicros } },
      });
      await tx.modelCreditLot.create({
        data: { id, organizationId, amountMicros, availableMicros: amountMicros },
      });
      await syncLotBalance(tx, organizationId, withheldMicros);
      return "granted";
    });
  } catch (error) {
    if (isUniqueViolation(error)) return "already-granted";
    throw error;
  }
}
