import type { ByokInterval, ByokTier } from "@rakazo/contracts";
import { BYOK_TIERS, ByokTierSchema, isUnifiedPlanPrice } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { prepareCreditLots, resizeCreditLot, syncLotBalance } from "./model-credit-lots.js";

const MICROS_PER_CENT = 10_000n;

function addUtcMonths(start: Date, months: number): Date {
  const year = start.getUTCFullYear();
  const month = start.getUTCMonth() + months;
  const day = start.getUTCDate();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month,
      Math.min(day, lastDay),
      start.getUTCHours(),
      start.getUTCMinutes(),
      start.getUTCSeconds(),
      start.getUTCMilliseconds(),
    ),
  );
}

/**
 * The current monthly allowance window for a paid unified subscription. Monthly subscriptions use
 * their billing period directly; yearly subscriptions roll over on the subscription's monthly
 * anniversary (matching sandbox-allowance.ts).
 */
export function unifiedPlanAllowanceWindow(
  periodStart: Date,
  periodEnd: Date,
  interval: ByokInterval,
  now = new Date(),
): { start: Date; end: Date } | null {
  if (periodEnd <= now) return null;
  if (interval !== "year") return { start: periodStart, end: periodEnd };
  let months = 0;
  let start = periodStart;
  for (;;) {
    const next = addUtcMonths(periodStart, months + 1);
    if (next > now || next >= periodEnd) {
      return { start, end: next < periodEnd ? next : periodEnd };
    }
    start = next;
    months += 1;
  }
}

export function planAllowanceLotId(subscriptionId: string, windowStart: Date): string {
  return `plan:${subscriptionId}:${windowStart.toISOString()}`;
}

/**
 * Idempotently ensures the organization's paid unified subscription has its current monthly AI
 * allowance lot in the credit ledger. Safe to call on every webhook sync or status read:
 * - Trialing, legacy BYOK ($15/$49/$99/$199), and unpaid/canceled subscriptions get nothing here.
 * - Mid-month tier upgrades resize the current window's lot upward to the new tier's allowance.
 */
export async function ensureUnifiedPlanAllowance(
  prisma: PrismaClient,
  organizationId: string,
  now = new Date(),
): Promise<boolean> {
  if (typeof prisma.billingAccount?.findUnique !== "function") return false;
  const billing = await prisma.billingAccount.findUnique({
    where: { organizationId },
    select: {
      subscriptionId: true,
      status: true,
      byokTier: true,
      byokInterval: true,
      byokPriceCents: true,
      creditAmountCents: true,
      currentPeriodStartsAt: true,
      currentPeriodEndsAt: true,
    },
  });
  if (
    billing?.status !== "active" ||
    billing.creditAmountCents ||
    !billing.subscriptionId ||
    !billing.currentPeriodStartsAt ||
    !billing.currentPeriodEndsAt
  )
    return false;

  const tier: ByokTier = ByokTierSchema.catch("standard").parse(billing.byokTier ?? "standard");
  const interval: ByokInterval = billing.byokInterval === "year" ? "year" : "month";
  if (!isUnifiedPlanPrice(tier, interval, billing.byokPriceCents)) return false;

  const window = unifiedPlanAllowanceWindow(
    billing.currentPeriodStartsAt,
    billing.currentPeriodEndsAt,
    interval,
    now,
  );
  if (!window) return false;

  const targetMicros = BigInt(BYOK_TIERS[tier].includedCreditCents) * MICROS_PER_CENT;
  if (targetMicros <= 0n) return false;

  const lotId = planAllowanceLotId(billing.subscriptionId, window.start);
  const existing = await prisma.modelCreditLot.findUnique({
    where: { id: lotId },
    select: { amountMicros: true },
  });
  if (existing && existing.amountMicros >= targetMicros) return false;

  const existingAccount = await prisma.modelCreditAccount.findUnique({ where: { organizationId } });
  if (!existingAccount) {
    try {
      await prisma.modelCreditAccount.create({ data: { organizationId } });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "organizationId" FROM model_credit_accounts WHERE "organizationId"=${organizationId} FOR UPDATE`;
    const current = await tx.modelCreditLot.findUnique({
      where: { id: lotId },
      select: { amountMicros: true },
    });
    if (current && current.amountMicros >= targetMicros) return false;

    const withheldMicros = await prepareCreditLots(tx, organizationId, now);
    if (current) {
      const delta = targetMicros - current.amountMicros;
      await resizeCreditLot(tx, lotId, targetMicros);
      await tx.modelCreditEntry.update({
        where: { id: lotId },
        data: { amountMicros: targetMicros },
      });
      await tx.modelCreditAccount.update({
        where: { organizationId },
        data: { balanceMicros: { increment: delta } },
      });
    } else {
      await tx.modelCreditEntry.create({
        data: {
          id: lotId,
          source: lotId,
          organizationId,
          amountMicros: targetMicros,
        },
      });
      await tx.modelCreditLot.create({
        data: {
          id: lotId,
          organizationId,
          amountMicros: targetMicros,
          availableMicros: targetMicros,
          expiresAt: window.end,
        },
      });
      await tx.modelCreditAccount.update({
        where: { organizationId },
        data: { balanceMicros: { increment: targetMicros } },
      });
    }
    await syncLotBalance(tx, organizationId, withheldMicros);
    return true;
  });
}
