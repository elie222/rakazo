import type { ByokInterval, ByokTier } from "@rakazo/contracts";
import { ByokTierSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { lockRows } from "../database/row-locks.js";
import { CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import { byokTierTerms, isUnifiedPlanPrice } from "./billing-configuration.js";
import { prepareCreditLots, resizeCreditLot, syncLotBalance } from "./model-credit-lots.js";

const MICROS_PER_CENT = 10_000n;
const MAX_CONFIRMED_PLAN_LOTS = 4_096;
const confirmedPlanLotsByPrisma = new WeakMap<object, Set<string>>();

function confirmedPlanLotsFor(prisma: object): Set<string> {
  let set = confirmedPlanLotsByPrisma.get(prisma);
  if (!set) {
    set = new Set();
    confirmedPlanLotsByPrisma.set(prisma, set);
  }
  return set;
}

function planLotKey(organizationId: string, lotId: string, targetMicros: bigint): string {
  return `${organizationId}\0${lotId}\0${targetMicros.toString()}`;
}

export function markConfirmedPlanLot(
  prisma: object,
  organizationId: string,
  lotId: string,
  targetMicros: bigint,
): void {
  const set = confirmedPlanLotsFor(prisma);
  const key = planLotKey(organizationId, lotId, targetMicros);
  if (set.size >= MAX_CONFIRMED_PLAN_LOTS && !set.has(key)) {
    set.delete(set.values().next().value!);
  }
  set.add(key);
}

interface UnifiedPlanBillingSnapshot {
  subscriptionId: string | null;
  status: string | null;
  byokTier: string | null;
  byokInterval: string | null;
  byokPriceCents: number | null;
  creditAmountCents: number | null;
  currentPeriodStartsAt: Date | null;
  currentPeriodEndsAt: Date | null;
}

interface NeededUnifiedPlanAllowance {
  lotId: string;
  targetMicros: bigint;
  window: { start: Date; end: Date };
}

/** Pure eligibility and lot calculation for a paid unified subscription's monthly AI allowance. */
export function neededUnifiedPlanAllowance(
  billing: UnifiedPlanBillingSnapshot | null | undefined,
  now = new Date(),
): NeededUnifiedPlanAllowance | null {
  if (
    billing?.status !== "active" ||
    billing.creditAmountCents ||
    !billing.subscriptionId ||
    !billing.currentPeriodStartsAt ||
    !billing.currentPeriodEndsAt
  )
    return null;

  const tier: ByokTier = ByokTierSchema.catch("standard").parse(billing.byokTier ?? "standard");
  const interval: ByokInterval = billing.byokInterval === "year" ? "year" : "month";
  if (!isUnifiedPlanPrice(tier, interval, billing.byokPriceCents)) return null;

  const window = unifiedPlanAllowanceWindow(
    billing.currentPeriodStartsAt,
    billing.currentPeriodEndsAt,
    interval,
    now,
  );
  if (!window) return null;

  const targetMicros = BigInt(byokTierTerms(tier)?.includedCreditCents ?? 0) * MICROS_PER_CENT;
  if (targetMicros <= 0n) return null;

  return { lotId: planAllowanceLotId(billing.subscriptionId, window.start), targetMicros, window };
}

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
 * anniversary.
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
 * Grants or resizes the unified plan allowance lot inside a transaction that already holds
 * `FOR UPDATE` on `model_credit_accounts`. Once confirmed for `(organizationId, lotId, targetMicros)`
 * on this Prisma client, subsequent calls skip the lot lookup because `amountMicros` only grows.
 */
export async function ensureUnifiedPlanAllowanceInLockedTransaction(
  prisma: PrismaClient,
  tx: Prisma.TransactionClient,
  organizationId: string,
  needed: NeededUnifiedPlanAllowance,
  now = new Date(),
): Promise<boolean> {
  if (
    confirmedPlanLotsFor(prisma).has(planLotKey(organizationId, needed.lotId, needed.targetMicros))
  )
    return false;
  const current = await tx.modelCreditLot.findUnique({
    where: { id: needed.lotId },
    select: { amountMicros: true },
  });
  if (current && current.amountMicros >= needed.targetMicros) {
    markConfirmedPlanLot(prisma, organizationId, needed.lotId, needed.targetMicros);
    return false;
  }

  const withheldMicros = await prepareCreditLots(tx, organizationId, now);
  if (current) {
    const delta = needed.targetMicros - current.amountMicros;
    await resizeCreditLot(tx, needed.lotId, needed.targetMicros);
    await tx.billingEntry.update({
      where: { id: needed.lotId },
      data: { amountMicros: needed.targetMicros },
    });
    await tx.modelCreditAccount.update({
      where: { organizationId },
      data: { balanceMicros: { increment: delta } },
    });
  } else {
    await tx.billingEntry.create({
      data: {
        id: needed.lotId,
        source: needed.lotId,
        organizationId,
        amountMicros: needed.targetMicros,
      },
    });
    await tx.modelCreditLot.create({
      data: {
        id: needed.lotId,
        organizationId,
        amountMicros: needed.targetMicros,
        availableMicros: needed.targetMicros,
        expiresAt: needed.window.end,
      },
    });
    await tx.modelCreditAccount.update({
      where: { organizationId },
      data: { balanceMicros: { increment: needed.targetMicros } },
    });
  }
  await syncLotBalance(tx, organizationId, withheldMicros);
  return true;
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
  const needed = neededUnifiedPlanAllowance(billing, now);
  if (!needed) return false;

  if (
    confirmedPlanLotsFor(prisma).has(planLotKey(organizationId, needed.lotId, needed.targetMicros))
  )
    return false;
  const existing = await prisma.modelCreditLot.findUnique({
    where: { id: needed.lotId },
    select: { amountMicros: true },
  });
  if (existing && existing.amountMicros >= needed.targetMicros) {
    markConfirmedPlanLot(prisma, organizationId, needed.lotId, needed.targetMicros);
    return false;
  }

  const existingAccount = await prisma.modelCreditAccount.findUnique({ where: { organizationId } });
  if (!existingAccount) {
    try {
      await prisma.modelCreditAccount.create({ data: { organizationId } });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  const granted = await prisma.$transaction(async (tx) => {
    await lockRows(tx, { model_credit_accounts: organizationId });
    return ensureUnifiedPlanAllowanceInLockedTransaction(prisma, tx, organizationId, needed, now);
  }, CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS);
  if (granted) markConfirmedPlanLot(prisma, organizationId, needed.lotId, needed.targetMicros);
  return granted;
}
