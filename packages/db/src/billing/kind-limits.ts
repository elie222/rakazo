import type { BillingKind } from "@rakazo/contracts";
import { BillingKindSchema } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../generated/prisma/client.js";
import { kindHasLimit, limitingPlan, parseByokInterval } from "./billing-configuration.js";
import { INCLUDED_LOT_ID_SQL, MICROS_PER_CENT } from "./model-credit-lots.js";
import { calendarMonthWindow, unifiedPlanAllowanceWindow } from "./plan-allowance.js";

type BillingSnapshot = {
  billingStatus: string | null;
  billingByokTier: string | null;
  billingByokInterval: string | null;
  billingByokPriceCents: number | null;
  billingCreditAmountCents: number | null;
  billingPeriodStartsAt: Date | null;
  billingPeriodEndsAt: Date | null;
};

export const BILLING_SNAPSHOT_SELECT = {
  status: true,
  byokTier: true,
  byokInterval: true,
  byokPriceCents: true,
  creditAmountCents: true,
  currentPeriodStartsAt: true,
  currentPeriodEndsAt: true,
} as const;

export function billingSnapshot(
  billing: {
    status: string | null;
    byokTier: string | null;
    byokInterval: string | null;
    byokPriceCents: number | null;
    creditAmountCents: number | null;
    currentPeriodStartsAt: Date | null;
    currentPeriodEndsAt: Date | null;
  } | null,
): BillingSnapshot | null {
  return (
    billing && {
      billingStatus: billing.status,
      billingByokTier: billing.byokTier,
      billingByokInterval: billing.byokInterval,
      billingByokPriceCents: billing.byokPriceCents,
      billingCreditAmountCents: billing.creditAmountCents,
      billingPeriodStartsAt: billing.currentPeriodStartsAt,
      billingPeriodEndsAt: billing.currentPeriodEndsAt,
    }
  );
}

function kindLimitCents(state: BillingSnapshot, kind: BillingKind) {
  return limitingPlan({
    status: state.billingStatus,
    byokTier: state.billingByokTier,
    byokInterval: state.billingByokInterval,
    byokPriceCents: state.billingByokPriceCents,
    creditAmountCents: state.billingCreditAmountCents,
  })?.limits[kind];
}

function periodWindow(state: BillingSnapshot | null, now: Date): { start: Date; end: Date } {
  return (
    (state?.billingPeriodStartsAt &&
      state.billingPeriodEndsAt &&
      unifiedPlanAllowanceWindow(
        state.billingPeriodStartsAt,
        state.billingPeriodEndsAt,
        parseByokInterval(state.billingByokInterval),
        now,
      )) ||
    calendarMonthWindow(now)
  );
}

export function periodStart(state: BillingSnapshot | null, now: Date): Date {
  return periodWindow(state, now).start;
}

async function includedKindSpentByKind(
  tx: Prisma.TransactionClient,
  organizationId: string,
  kinds: readonly BillingKind[],
  since: Date,
): Promise<Map<string, bigint>> {
  const rows = await tx.$queryRaw<Array<{ kind: string; spent: bigint }>>`
    SELECT e.kind, COALESCE(SUM((a->>'amountMicros')::bigint), 0)::bigint AS "spent"
    FROM model_credit_entries e
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(e.allocations) = 'array' THEN e.allocations ELSE '[]'::jsonb END
    ) a
    WHERE e."organizationId"=${organizationId} AND e.kind = ANY(${[...kinds]}::text[])
      AND e."createdAt" >= ${since} AND e.source LIKE 'call:%'
      AND ${INCLUDED_LOT_ID_SQL(Prisma.sql`a->>'lotId'`)}
    GROUP BY e.kind`;
  return new Map(rows.map((row) => [row.kind, BigInt(row.spent)]));
}

async function readIncludedKindLimits(
  prisma: PrismaClient,
  organizationId: string,
  kinds: readonly BillingKind[],
  now: Date,
): Promise<{
  limits: Array<{ kind: BillingKind; limitMicros: bigint; leftMicros: bigint }>;
  resetsAt: Date | null;
}> {
  if (!kinds.some(kindHasLimit)) return { limits: [], resetsAt: null };
  const state = billingSnapshot(
    await prisma.billingAccount.findUnique({
      where: { organizationId },
      select: BILLING_SNAPSHOT_SELECT,
    }),
  );
  if (!state) return { limits: [], resetsAt: null };
  const limited = kinds.flatMap((kind) => {
    const cents = kindLimitCents(state, kind);
    return cents !== undefined ? [{ kind, limitMicros: BigInt(cents) * MICROS_PER_CENT }] : [];
  });
  if (!limited.length) return { limits: [], resetsAt: null };
  const { start: since, end: resetsAt } = periodWindow(state, now);
  const spentByKind = await includedKindSpentByKind(
    prisma,
    organizationId,
    limited.map((item) => item.kind),
    since,
  );
  const limits = limited.map(({ kind, limitMicros }) => {
    const room = limitMicros - (spentByKind.get(kind) ?? 0n);
    return { kind, limitMicros, leftMicros: room > 0n ? room : 0n };
  });
  return { limits, resetsAt };
}

/** The kinds whose limit on included credits is used up this period, and when it resets. */
export async function usedUpKindLimits(
  prisma: PrismaClient,
  organizationId: string,
  now = new Date(),
): Promise<Array<{ kind: BillingKind; resetsAt: Date }>> {
  const { limits, resetsAt } = await readIncludedKindLimits(
    prisma,
    organizationId,
    BillingKindSchema.options,
    now,
  );
  if (!resetsAt) return [];
  return limits
    .filter((limit) => limit.limitMicros > 0n && limit.leftMicros === 0n)
    .map((limit) => ({ kind: limit.kind, resetsAt }));
}

export async function includedKindRoom(
  tx: Prisma.TransactionClient,
  organizationId: string,
  kind: BillingKind,
  state: BillingSnapshot,
  now: Date,
): Promise<bigint | null> {
  const limitCents = kindLimitCents(state, kind);
  if (limitCents === undefined) return null;
  const spentByKind = await includedKindSpentByKind(
    tx,
    organizationId,
    [kind],
    periodStart(state, now),
  );
  const room = BigInt(limitCents) * MICROS_PER_CENT - (spentByKind.get(kind) ?? 0n);
  return room > 0n ? room : 0n;
}

/**
 * Each limited kind's monthly limit on the organization's included credits and what is left of
 * it, in micros; kinds the plan does not limit are left out.
 */
export async function includedKindLimits(
  prisma: PrismaClient,
  organizationId: string,
  kinds: readonly BillingKind[],
  now = new Date(),
): Promise<Array<{ kind: BillingKind; limitMicros: bigint; leftMicros: bigint }>> {
  return (await readIncludedKindLimits(prisma, organizationId, kinds, now)).limits;
}
