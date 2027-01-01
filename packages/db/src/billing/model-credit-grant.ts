import type { PrismaClient } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
import { CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import { hasBillingAccess, isOwnerRole } from "./billing.js";
import { trialTerms } from "./billing-configuration.js";
import { prepareCreditLots, syncLotBalance } from "./model-credit-lots.js";
import { creditAccount } from "./model-credits.js";

/** The entry, its lot and its journal source share one id, so one organization holds one grant. */
export const modelCreditGrantId = (organizationId: string) => `grant:${organizationId}`;

export type ModelCreditGrant = "granted" | "already-granted" | "ineligible";

/**
 * Gives an own-key plan its one-time model credit. A retry finds the organization's grant and
 * gives nothing more; an owner who was given one for another organization gets none. Only a
 * running own-key plan that is not cancelling is eligible.
 */
export async function grantModelCredit(
  prisma: PrismaClient,
  target: { organizationId: string; ownerUserId: string; trialSubscriptionId?: string },
  now = new Date(),
): Promise<ModelCreditGrant> {
  const { organizationId, ownerUserId } = target;
  const id = modelCreditGrantId(organizationId);
  // The trial's included credit: a starter balance for trying the product before connecting a model.
  const amountMicros = BigInt(trialTerms()?.includedCreditCents ?? 0) * 10_000n;
  if (amountMicros <= 0n) return "ineligible";
  await creditAccount(prisma, organizationId);
  return prisma.$transaction(async (tx) => {
    await lockRows(tx, { model_credit_accounts: organizationId });
    if (await tx.billingEntry.findUnique({ where: { source: id }, select: { id: true } }))
      // Only the owner it was given to: one who took the organization over later got nothing.
      return (await tx.user.findFirst({
        where: { id: ownerUserId, modelCreditGrantedAt: { not: null } },
        select: { id: true },
      }))
        ? "already-granted"
        : "ineligible";
    await lockRows(tx, { billing_accounts: organizationId });
    const organization = await tx.organization.findUnique({
      where: { id: organizationId },
      select: {
        billing: {
          select: {
            subscriptionId: true,
            status: true,
            creditAmountCents: true,
            cancelAtPeriodEnd: true,
          },
        },
        modelCredits: { select: { mode: true } },
      },
    });
    const billing = organization?.billing;
    if (
      !billing ||
      (target.trialSubscriptionId !== undefined &&
        (billing.subscriptionId !== target.trialSubscriptionId || billing.status !== "trialing")) ||
      !hasBillingAccess(billing.status) ||
      billing.cancelAtPeriodEnd ||
      billing.creditAmountCents ||
      organization.modelCredits?.mode !== "byok"
    )
      return "ineligible";
    const owner = await tx.user.findFirst({
      where: { id: ownerUserId, modelCreditGrantedAt: null },
      select: { members: { where: { organizationId }, select: { role: true } } },
    });
    if (!owner?.members.some(({ role }) => isOwnerRole(role))) return "ineligible";
    const claimed = await tx.user.updateMany({
      where: { id: ownerUserId, modelCreditGrantedAt: null },
      data: { modelCreditGrantedAt: now },
    });
    if (claimed.count !== 1) return "ineligible";
    const withheldMicros = await prepareCreditLots(tx, organizationId, now);
    await tx.billingEntry.create({ data: { id, source: id, organizationId, amountMicros } });
    await tx.modelCreditAccount.update({
      where: { organizationId },
      data: { balanceMicros: { increment: amountMicros } },
    });
    await tx.modelCreditLot.create({
      data: { id, organizationId, amountMicros, availableMicros: amountMicros },
    });
    // A balance below zero (a lost dispute's debt) is repaid from the grant like any other credit.
    await syncLotBalance(tx, organizationId, withheldMicros);
    return "granted";
  }, CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS);
}

/** Whether an own-key organization has some of its grant left to spend. */
export async function holdsUnspentCreditGrant(
  prisma: PrismaClient,
  organizationId: string,
): Promise<boolean> {
  const grant = await prisma.modelCreditLot.findFirst({
    where: {
      id: modelCreditGrantId(organizationId),
      availableMicros: { gt: 0n },
      account: { mode: "byok" },
    },
    select: { id: true },
  });
  return grant !== null;
}

/**
 * Records the first spend of an organization's grant. True for exactly one caller, once a call
 * has drawn on it.
 */
export async function claimFirstGrantSpend(
  prisma: PrismaClient,
  organizationId: string,
): Promise<boolean> {
  const claimed = await prisma.$executeRaw`
    UPDATE model_credit_accounts SET "grantSpentAt" = now()
    WHERE "organizationId" = ${organizationId} AND "grantSpentAt" IS NULL
      AND EXISTS (
        SELECT 1 FROM model_credit_lots
        WHERE id = ${modelCreditGrantId(organizationId)} AND "usedMicros" > 0
      )`;
  return claimed === 1;
}
