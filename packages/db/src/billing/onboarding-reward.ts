import type { OnboardingChecklistStepId } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
import { hasBillingAccess } from "./billing.js";
import { prepareCreditLots, syncLotBalance } from "./model-credit-lots.js";
import { creditAccount } from "./model-credits.js";

const MICROS_PER_CENT = 10_000n;

/** One-time ledger source per user and onboarding step, so each milestone pays out at most once. */
const onboardingRewardId = (userId: string, stepId: OnboardingChecklistStepId) =>
  `onboarding:${userId}:${stepId}`;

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
  const id = onboardingRewardId(userId, stepId);
  await creditAccount(prisma, organizationId);
  return prisma.$transaction(async (tx) => {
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
    const billing = organization?.billing;
    if (!billing || !hasBillingAccess(billing.status) || billing.cancelAtPeriodEnd) {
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
}
