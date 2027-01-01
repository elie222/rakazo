import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentUsage, BillingCreditPurchase } from "@rakazo/adapter-kit";
import type { BillingKind } from "@rakazo/contracts";
import { BillingKindSchema } from "@rakazo/contracts";
import {
  BillingKindLimitError,
  MODEL_CREDITS_EXHAUSTED_ERROR,
  MODEL_UNPRICED_FOR_CREDITS_ERROR,
} from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { lockRows } from "../database/row-locks.js";
import { CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import { Prisma } from "../generated/prisma/client.js";
import { FREE_BYOK_ACCOUNT_SELECT } from "./billing.js";
import { kindHasLimit, limitingPlan } from "./billing-configuration.js";
import { enforceMemberBudget, memberBudgetRoomMicros } from "./member-budget.js";
import { enforceModelCreditCap, modelCreditCapRoomMicros } from "./model-credit-cap.js";
import type { CreditAllocation } from "./model-credit-lots.js";
import {
  allocateCreditLots,
  allocatedMicros,
  eligibleLotTotals,
  expireCreditLots,
  INCLUDED_LOT_ID_SQL,
  prepareCreditLots,
  resizeCreditLot,
  returnCreditLots,
  storedCreditAllocations,
  syncLotBalance,
} from "./model-credit-lots.js";
import {
  ensureUnifiedPlanAllowance,
  ensureUnifiedPlanAllowanceInLockedTransaction,
  markConfirmedPlanLot,
  neededUnifiedPlanAllowance,
  unifiedPlanAllowanceWindow,
} from "./plan-allowance.js";

export const MICROS_PER_DOLLAR = 1_000_000;
/** A charge the reconciler settled from counted tokens once the provider could not report one. */
export const RECONCILED_ESTIMATE_COST_SOURCE = "reconciled-estimate";

function chargeMicros(costUsd: number, kind: string | null) {
  const micros = costUsd * MICROS_PER_DOLLAR;
  // A fixed search price and its multiplier can land just above a whole micro.
  if (kind === "web_search") {
    const whole = Math.round(micros);
    if (whole > 0 && Math.abs(micros - whole) <= 2 * Number.EPSILON * micros) return BigInt(whole);
  }
  return BigInt(Math.ceil(micros));
}

export async function creditAccount(prisma: PrismaClient, organizationId: string) {
  if (
    typeof prisma.modelCreditAccount.findUnique === "function" &&
    typeof prisma.modelCreditAccount.create === "function"
  ) {
    const existing = await prisma.modelCreditAccount.findUnique({ where: { organizationId } });
    if (existing) return existing;
    try {
      return await prisma.modelCreditAccount.create({ data: { organizationId } });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      return prisma.modelCreditAccount.findUniqueOrThrow({ where: { organizationId } });
    }
  }
  try {
    return await prisma.modelCreditAccount.upsert({
      where: { organizationId },
      create: { organizationId },
      update: {},
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return prisma.modelCreditAccount.findUniqueOrThrow({ where: { organizationId } });
  }
}

function subtractLapsed(balanceMicros: bigint, total: bigint, lapsed: bigint): bigint {
  const funded = balanceMicros > 0n ? balanceMicros : 0n;
  const unsynced = total - funded;
  const expiring = lapsed - (unsynced > 0n ? unsynced : 0n);
  return balanceMicros - (expiring > 0n ? expiring : 0n);
}

/**
 * Lightweight single-statement snapshot of funding mode and unexpired credit balance.
 * One SELECT already reads a consistent MVCC snapshot without opening a RepeatableRead transaction
 * or joining free BYOK tiers. Falls back to `unexpiredCreditAccount` if the account row is absent.
 */
export async function unexpiredCreditBalance(
  prisma: PrismaClient,
  organizationId: string,
  now = new Date(),
): Promise<{ mode: string | null; balanceMicros: bigint }> {
  if (typeof prisma.$queryRaw === "function" && typeof prisma.$connect === "function") {
    const [row] = await prisma.$queryRaw<
      Array<{
        mode: string | null;
        balanceMicros: bigint;
        total: bigint;
        lapsed: bigint;
      }>
    >`
      SELECT
        a.mode AS "mode",
        a."balanceMicros" AS "balanceMicros",
        COALESCE((SELECT SUM("availableMicros") FROM model_credit_lots WHERE "organizationId"=${organizationId} AND "availableMicros" > 0), 0)::bigint AS "total",
        COALESCE((SELECT SUM("availableMicros") FILTER (WHERE "expiresAt" <= ${now}) FROM model_credit_lots WHERE "organizationId"=${organizationId} AND "availableMicros" > 0), 0)::bigint AS "lapsed"
      FROM model_credit_accounts a
      WHERE a."organizationId"=${organizationId}
      LIMIT 1`;
    if (row) {
      return {
        mode: row.mode,
        balanceMicros: subtractLapsed(
          BigInt(row.balanceMicros),
          BigInt(row.total),
          BigInt(row.lapsed),
        ),
      };
    }
  }
  const account = await unexpiredCreditAccount(prisma, organizationId, now);
  return { mode: account.mode, balanceMicros: account.balanceMicros };
}

/**
 * Reads never lock the wallet. Lapsed credits the reconciler has not expired yet are left out,
 * after the lot sync that expiry runs first, which spends the soonest-expiring lots.
 */
export async function unexpiredCreditAccount(
  prisma: PrismaClient,
  organizationId: string,
  now = new Date(),
) {
  const readSnapshot = () =>
    prisma.$transaction(
      async (tx) => {
        const accountPromise =
          typeof tx.modelCreditAccount.findUnique === "function"
            ? tx.modelCreditAccount.findUnique({
                where: { organizationId },
                include: { freeByokTiers: FREE_BYOK_ACCOUNT_SELECT.freeByokTiers },
              })
            : tx.modelCreditAccount.findUniqueOrThrow({
                where: { organizationId },
                include: { freeByokTiers: FREE_BYOK_ACCOUNT_SELECT.freeByokTiers },
              });
        if (typeof tx.$queryRaw === "function") {
          const [account, [lotSums]] = await Promise.all([
            accountPromise,
            tx.$queryRaw<Array<{ total: bigint; lapsed: bigint }>>`
              SELECT
                COALESCE(SUM("availableMicros"), 0)::bigint AS "total",
                COALESCE(SUM("availableMicros") FILTER (WHERE "expiresAt" <= ${now}), 0)::bigint AS "lapsed"
              FROM model_credit_lots
              WHERE "organizationId"=${organizationId} AND "availableMicros" > 0`,
          ]);
          return { account, total: lotSums?.total ?? 0n, lapsed: lotSums?.lapsed ?? 0n };
        }
        const live = { organizationId, availableMicros: { gt: 0n } };
        const [account, lots, lapsed] = await Promise.all([
          accountPromise,
          tx.modelCreditLot.aggregate({ where: live, _sum: { availableMicros: true } }),
          tx.modelCreditLot.aggregate({
            where: { ...live, expiresAt: { lte: now } },
            _sum: { availableMicros: true },
          }),
        ]);
        return {
          account,
          total: lots._sum.availableMicros ?? 0n,
          lapsed: lapsed._sum.availableMicros ?? 0n,
        };
      },
      { isolationLevel: "RepeatableRead" },
    );

  let snapshot = await readSnapshot();
  if (!snapshot.account) {
    await creditAccount(prisma, organizationId);
    snapshot = await readSnapshot();
    if (!snapshot.account) {
      throw new Error(`Model credit account not found for organization ${organizationId}`);
    }
  }
  return {
    ...snapshot.account,
    balanceMicros: subtractLapsed(snapshot.account.balanceMicros, snapshot.total, snapshot.lapsed),
  };
}

/**
 * How much of the current monthly allowance is spent, and what is left of top-ups, from one read
 * of the grants; null when no monthly allowance is live. The current period's grants are the ones
 * lapsing last: an earlier period's that a resubscription left behind is spent first and stays out.
 */
export async function monthlyCreditUsage(
  prisma: PrismaClient,
  organizationId: string,
  now = new Date(),
): Promise<{ usedPercent: number; resetsAt: Date; extraMicros: bigint } | null> {
  const lots = await prisma.modelCreditLot.findMany({
    where: { organizationId, OR: [{ expiresAt: { gt: now } }, { expiresAt: null }] },
    select: { amountMicros: true, availableMicros: true, expiresAt: true },
  });
  const left = (picked: typeof lots) =>
    picked.reduce((sum, lot) => sum + (lot.availableMicros > 0n ? lot.availableMicros : 0n), 0n);
  const resetsAt = Math.max(0, ...lots.map((lot) => lot.expiresAt?.getTime() ?? 0));
  const current = lots.filter((lot) => lot.expiresAt?.getTime() === resetsAt);
  const granted = current.reduce((sum, lot) => sum + lot.amountMicros, 0n);
  if (granted <= 0n) return null;
  const used = 100 - Number((left(current) * 10_000n) / granted) / 100;
  return {
    usedPercent: Math.min(100, Math.max(0, used)),
    resetsAt: new Date(resetsAt),
    extraMicros: left(lots.filter((lot) => lot.expiresAt === null)),
  };
}

/**
 * Payment replay, refunds and disputes reconcile one durable grant. Refunds can never be
 * re-credited; credits an open dispute holds come back when it is won. `read` is the account's
 * read number taken before the provider read. A read older than the one that last changed this
 * purchase, or than a read that finished applying everything it saw, is skipped, so it cannot
 * release a hold a newer read placed. Returns the micros a purchase seen for the first time
 * granted.
 */
export async function reconcileCreditPurchase(
  prisma: PrismaClient,
  organizationId: string,
  purchase: BillingCreditPurchase & { allowedKinds?: string[] },
  now = new Date(),
  read?: bigint,
) {
  const disputedCents = purchase.disputedCents ?? 0;
  if (
    !Number.isSafeInteger(purchase.amountCents) ||
    purchase.amountCents < 0 ||
    !Number.isSafeInteger(disputedCents) ||
    disputedCents < 0
  )
    throw new Error("Invalid credit purchase");
  await creditAccount(prisma, organizationId);
  return prisma.$transaction(async (tx) => {
    const [account] = await tx.$queryRaw<[{ purchaseReadApplied: bigint }]>`
      SELECT "purchaseReadApplied" FROM model_credit_accounts WHERE "organizationId" = ${organizationId} FOR UPDATE`;
    if (read !== undefined && read < account.purchaseReadApplied) return 0;
    const withheldMicros = await prepareCreditLots(tx, organizationId, now);
    await expireCreditLots(tx, organizationId, now);
    const source = `purchase:${purchase.id}`;
    const existing = await tx.billingEntry.findUnique({ where: { source } });
    if (existing && existing.organizationId !== organizationId)
      throw new Error("Credit purchase belongs to another account");
    if (read !== undefined && existing && read < existing.purchaseRead) return 0;
    // Only what a dispute holds can come back; a refund or a lost dispute lowers the ceiling for good.
    const ceiling = existing ? existing.amountMicros + existing.disputedMicros : undefined;
    const paid = BigInt(purchase.amountCents) * 10_000n;
    const kept = ceiling !== undefined && ceiling < paid ? ceiling : paid;
    const held = BigInt(disputedCents) * 10_000n;
    const amountMicros = held < kept ? kept - held : 0n;
    const disputedMicros = kept - amountMicros;
    if (!existing && kept === 0n) return 0;
    const delta = amountMicros - (existing?.amountMicros ?? 0n);
    const expiresAt = purchase.expiresAt === undefined ? undefined : new Date(purchase.expiresAt);
    if (expiresAt && !Number.isFinite(expiresAt.getTime()))
      throw new Error("Invalid credit expiration");
    const previousLot = existing
      ? await tx.modelCreditLot.findUnique({ where: { id: existing.id } })
      : null;
    if (
      existing &&
      delta === 0n &&
      existing.disputedMicros === disputedMicros &&
      previousLot &&
      (!expiresAt || previousLot.expiresAt?.getTime() === expiresAt.getTime())
    ) {
      // Fence older reads even before this sync finishes the rest of its purchases.
      if (read !== undefined && read > existing.purchaseRead)
        await tx.billingEntry.update({
          where: { id: existing.id },
          data: { purchaseRead: read },
        });
      return 0;
    }
    const entry = await tx.billingEntry.upsert({
      where: { source },
      create: { source, organizationId, amountMicros, disputedMicros, purchaseRead: read },
      update: {
        amountMicros,
        disputedMicros,
        ...(read !== undefined ? { purchaseRead: read } : {}),
      },
    });
    if (delta !== 0n)
      await tx.modelCreditAccount.update({
        where: { organizationId },
        data: { balanceMicros: { increment: delta } },
      });
    await tx.modelCreditLot.upsert({
      where: { id: entry.id },
      create: {
        id: entry.id,
        organizationId,
        amountMicros,
        availableMicros: amountMicros,
        allowedKinds: purchase.allowedKinds,
        expiresAt,
      },
      update: {},
    });
    await resizeCreditLot(tx, entry.id, amountMicros, expiresAt);
    // Spending a cut grant had already used is charged to other lots and remembered, so winning the
    // dispute gives it back to those lots, each keeping its own expiry.
    const owed = (
      lot: { amountMicros: bigint; usedMicros: bigint; expiredMicros: bigint } | null,
    ) =>
      lot && lot.usedMicros + lot.expiredMicros > lot.amountMicros
        ? lot.usedMicros + lot.expiredMicros - lot.amountMicros
        : 0n;
    const owedBefore = owed(previousLot);
    const owedNow = owed(await tx.modelCreditLot.findUniqueOrThrow({ where: { id: entry.id } }));
    const charged = existing ? storedCreditAllocations(existing) : [];
    // Read before the return, which lowers the stored allocations in place.
    const chargedMicros = allocatedMicros(charged);
    const covering =
      owedNow > owedBefore
        ? [...charged, ...(await allocateCreditLots(tx, organizationId, owedNow - owedBefore, now))]
        : await returnCreditLots(tx, charged, owedBefore - owedNow, now);
    if (allocatedMicros(covering) !== chargedMicros)
      await tx.billingEntry.update({
        where: { id: entry.id },
        data: { allocations: covering },
      });
    // What no remembered charge covers returns with this purchase's expiry, never as lasting credit.
    await syncLotBalance(
      tx,
      organizationId,
      withheldMicros,
      existing && delta > 0n ? (previousLot?.expiresAt ?? null) : undefined,
    );
    await expireCreditLots(tx, organizationId, now);
    return existing ? 0 : Number(amountMicros);
  }, CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS);
}

type BillingSnapshot = {
  billingStatus: string | null;
  billingByokTier: string | null;
  billingByokInterval: string | null;
  billingByokPriceCents: number | null;
  billingCreditAmountCents: number | null;
  billingPeriodStartsAt: Date | null;
  billingPeriodEndsAt: Date | null;
};

function billingSnapshot(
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

/** The plan's current monthly window, else the calendar month in UTC. */
function periodWindow(state: BillingSnapshot | null, now: Date): { start: Date; end: Date } {
  return (
    (state?.billingPeriodStartsAt &&
      state.billingPeriodEndsAt &&
      unifiedPlanAllowanceWindow(
        state.billingPeriodStartsAt,
        state.billingPeriodEndsAt,
        state.billingByokInterval === "year" ? "year" : "month",
        now,
      )) || {
      start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
      end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
    }
  );
}

function periodStart(state: BillingSnapshot | null, now: Date): Date {
  return periodWindow(state, now).start;
}

/** The kinds whose limit on included credits is used up this period, and when it resets. */
export async function usedUpKindLimits(
  prisma: PrismaClient,
  organizationId: string,
  now = new Date(),
): Promise<Array<{ kind: BillingKind; resetsAt: Date }>> {
  const limits = await includedKindLimits(prisma, organizationId, BillingKindSchema.options, now);
  const usedUp = limits.filter((limit) => limit.limitMicros > 0n && limit.leftMicros === 0n);
  if (!usedUp.length) return [];
  const { end } = periodWindow(
    billingSnapshot(await prisma.billingAccount.findUnique({ where: { organizationId } })),
    now,
  );
  return usedUp.map((limit) => ({ kind: limit.kind, resetsAt: end }));
}

/**
 * What each computer was charged this period, in micros, by computer id. Time still held is
 * counted once its run settles.
 */
export async function computerChargesThisPeriod(
  prisma: PrismaClient,
  organizationId: string,
  now = new Date(),
): Promise<Map<string, number>> {
  const since = periodStart(
    billingSnapshot(await prisma.billingAccount.findUnique({ where: { organizationId } })),
    now,
  );
  const rows = await prisma.$queryRaw<Array<{ computerId: string; micros: bigint }>>`
    SELECT split_part("callId", ':', 2) AS "computerId", SUM(-"amountMicros")::bigint AS micros
    FROM model_credit_entries
    WHERE "organizationId"=${organizationId} AND kind='computer' AND NOT pending
      AND "createdAt" >= ${since}
    GROUP BY 1`;
  return new Map(rows.map((row) => [row.computerId, Number(row.micros)]));
}

/**
 * How much more of the plan's included credits this kind may spend this period, or null when
 * the plan does not limit it. The period is the plan's monthly window, else the calendar month.
 */
async function includedKindRoom(
  tx: Prisma.TransactionClient,
  organizationId: string,
  kind: BillingKind,
  state: BillingSnapshot,
  now: Date,
): Promise<bigint | null> {
  const limitCents = kindLimitCents(state, kind);
  if (limitCents === undefined) return null;
  const since = periodStart(state, now);
  const [row] = await tx.$queryRaw<[{ spent: bigint }]>`
    SELECT COALESCE(SUM((a->>'amountMicros')::bigint), 0)::bigint AS "spent"
    FROM model_credit_entries e
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(e.allocations) = 'array' THEN e.allocations ELSE '[]'::jsonb END
    ) a
    WHERE e."organizationId"=${organizationId} AND e.kind=${kind} AND e."createdAt" >= ${since}
      AND e.source LIKE 'call:%' AND ${INCLUDED_LOT_ID_SQL(Prisma.sql`a->>'lotId'`)}`;
  const room = BigInt(limitCents) * 10_000n - BigInt(row?.spent ?? 0n);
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
  if (!kinds.some(kindHasLimit)) return [];
  const state = billingSnapshot(
    await prisma.billingAccount.findUnique({ where: { organizationId } }),
  );
  if (!state) return [];
  const limits = [];
  for (const kind of kinds) {
    const limitCents = kindLimitCents(state, kind);
    const left = await includedKindRoom(prisma, organizationId, kind, state, now);
    if (limitCents !== undefined && left !== null)
      limits.push({ kind, limitMicros: BigInt(limitCents) * 10_000n, leftMicros: left });
  }
  return limits;
}

/**
 * The most a new hold of `kind` could take now, in micros: the unexpired balance, within what the
 * kind's limit leaves of included credits plus bought credits, the member's budget and any
 * operator cap. It reads without the wallet lock, so the reservation still decides. Runs as system.
 */
export async function fundableCreditMicros(
  prisma: PrismaClient,
  kind: BillingKind,
  organizationId: string,
  userId: string,
  now = new Date(),
): Promise<bigint> {
  await ensureUnifiedPlanAllowance(prisma, organizationId, now);
  const balance = await unexpiredCreditBalance(prisma, organizationId, now);
  const totals = await eligibleLotTotals(prisma, organizationId, kind, now);
  const rooms = [balance.balanceMicros - totals.excluded];
  if (kindHasLimit(kind)) {
    const state = billingSnapshot(
      await prisma.billingAccount.findUnique({ where: { organizationId } }),
    );
    const included = state && (await includedKindRoom(prisma, organizationId, kind, state, now));
    if (included != null) rooms.push(included + totals.bought);
  }
  for (const room of [
    await memberBudgetRoomMicros(prisma, organizationId, userId, now),
    await modelCreditCapRoomMicros(prisma, userId),
  ])
    if (room !== null) rooms.push(room);
  const fundable = rooms.reduce((least, room) => (room < least ? room : least));
  return fundable > 0n ? fundable : 0n;
}

/**
 * Holds the most an action of `kind` can cost before it runs. Atomic debit prevents concurrent
 * calls from reserving the same available funds. Where the plan limits the kind, included credits
 * pay up to what the limit leaves and bought credits pay the rest.
 */
export async function reserveCredits(
  prisma: PrismaClient,
  kind: BillingKind,
  organizationId: string,
  maxCostUsd: number,
  attribution?: {
    callId?: string;
    userId?: string;
    spaceId?: string;
    botId?: string;
    priceMultiple?: number;
    runId?: string;
    provider?: string;
    model?: string;
    usage?: AgentUsage;
  },
  now = new Date(),
) {
  const limited = kindHasLimit(kind);
  if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0 || maxCostUsd > 10_000)
    throw new Error(MODEL_UNPRICED_FOR_CREDITS_ERROR);
  const amountMicros = chargeMicros(maxCostUsd, kind);
  const callId = attribution?.callId ?? randomUUID();
  const source = `call:${callId}`;
  const attempt = async (allowMissingAccountRetry: boolean): Promise<string> => {
    let grantedLot: { lotId: string; targetMicros: bigint } | undefined;
    const id = await prisma.$transaction(async (tx) => {
      grantedLot = undefined;
      // Acquire the account lock first so the combined post-lock read sees committed state even
      // when this transaction waited behind a concurrent reservation or budget update.
      await tx.$queryRaw`
        SELECT "organizationId" FROM model_credit_accounts
        WHERE "organizationId"=${organizationId} FOR UPDATE`;
      const [state] = await tx.$queryRaw<
        Array<{
          balanceMicros: bigint;
          modelCreditCapMicros: bigint | null;
          hasExistingCall: boolean;
          memberBudgetCents: number | null;
          lotsClean: boolean;
          firstLotId: string | null;
          firstLotAvailable: bigint | null;
          billingSubscriptionId: string | null;
          billingStatus: string | null;
          billingByokTier: string | null;
          billingByokInterval: string | null;
          billingByokPriceCents: number | null;
          billingCreditAmountCents: number | null;
          billingPeriodStartsAt: Date | null;
          billingPeriodEndsAt: Date | null;
        }>
      >`
        SELECT
          a."balanceMicros" AS "balanceMicros",
          (SELECT "modelCreditCapMicros" FROM "user" WHERE id=${attribution?.userId ?? null}) AS "modelCreditCapMicros",
          EXISTS (SELECT 1 FROM model_credit_entries WHERE "callId"=${callId}) AS "hasExistingCall",
          (SELECT "monthlyCreditBudgetCents" FROM "member" WHERE "organizationId"=${organizationId} AND "userId"=${attribution?.userId ?? null} LIMIT 1) AS "memberBudgetCents",
          (
            a."balanceMicros" >= 0
            AND COALESCE((SELECT SUM("availableMicros") FROM model_credit_lots WHERE "organizationId"=${organizationId} AND "availableMicros" > 0), 0) = a."balanceMicros"
            AND NOT EXISTS (SELECT 1 FROM model_credit_lots WHERE "organizationId"=${organizationId} AND "availableMicros" > 0 AND "expiresAt" <= ${now})
            AND NOT EXISTS (
              SELECT 1 FROM model_credit_entries e LEFT JOIN model_credit_lots l ON l.id = e.id
              WHERE e."organizationId"=${organizationId} AND e.source LIKE 'purchase:%'
                AND ((l.id IS NULL AND e."amountMicros" > 0) OR l."amountMicros" <> e."amountMicros")
            )
            AND NOT EXISTS (
              SELECT 1 FROM model_credit_entries
              WHERE "organizationId"=${organizationId} AND source LIKE 'call:%'
                AND ((allocations IS NULL AND "amountMicros" < 0) OR "fundedMicros" > GREATEST(-"amountMicros", 0))
            )
          ) AS "lotsClean",
          lot.id AS "firstLotId",
          lot."availableMicros" AS "firstLotAvailable",
          b."subscriptionId" AS "billingSubscriptionId",
          b.status AS "billingStatus",
          b."byokTier" AS "billingByokTier",
          b."byokInterval" AS "billingByokInterval",
          b."byokPriceCents" AS "billingByokPriceCents",
          b."creditAmountCents" AS "billingCreditAmountCents",
          b."currentPeriodStartsAt" AS "billingPeriodStartsAt",
          b."currentPeriodEndsAt" AS "billingPeriodEndsAt"
        FROM model_credit_accounts a
        LEFT JOIN billing_accounts b ON b."organizationId" = a."organizationId"
        LEFT JOIN LATERAL (
          SELECT id, "availableMicros"
          FROM model_credit_lots
          WHERE "organizationId"=${organizationId}
            AND "availableMicros" > 0
            AND (cardinality("allowedKinds")=0 OR ${kind}=ANY("allowedKinds"))
            AND ("expiresAt" IS NULL OR "expiresAt" > ${now})
          ORDER BY "expiresAt" ASC NULLS LAST, "createdAt" ASC, id ASC
          LIMIT 1
        ) lot ON true
        WHERE a."organizationId"=${organizationId}`;

      if (!state && allowMissingAccountRetry) return "";

      const neededAllowance = state
        ? neededUnifiedPlanAllowance(
            {
              subscriptionId: state.billingSubscriptionId,
              status: state.billingStatus,
              byokTier: state.billingByokTier,
              byokInterval: state.billingByokInterval,
              byokPriceCents: state.billingByokPriceCents,
              creditAmountCents: state.billingCreditAmountCents,
              currentPeriodStartsAt: state.billingPeriodStartsAt,
              currentPeriodEndsAt: state.billingPeriodEndsAt,
            },
            now,
          )
        : null;
      const allowanceGranted = neededAllowance
        ? await ensureUnifiedPlanAllowanceInLockedTransaction(
            prisma,
            tx,
            organizationId,
            neededAllowance,
            now,
          )
        : false;
      if (allowanceGranted && neededAllowance) {
        grantedLot = { lotId: neededAllowance.lotId, targetMicros: neededAllowance.targetMicros };
      }

      // Fast path for the common case: clean lots, single covering lot, no duplicate callId,
      // and no member budget or user cap. Collapses account debit, lot allocation, and journal
      // insert into one round trip under the held account lock.
      const includedRoom =
        limited && state && !state.hasExistingCall
          ? await includedKindRoom(tx, organizationId, kind, state, now)
          : null;
      if (
        state &&
        includedRoom === null &&
        !allowanceGranted &&
        !state.hasExistingCall &&
        state.memberBudgetCents == null &&
        state.modelCreditCapMicros == null &&
        state.lotsClean &&
        state.balanceMicros >= amountMicros &&
        state.firstLotId != null &&
        state.firstLotAvailable != null &&
        state.firstLotAvailable >= amountMicros
      ) {
        const usageJson = attribution?.usage ? JSON.stringify(attribution.usage) : null;
        const allocationsJson = JSON.stringify([
          { lotId: state.firstLotId, amountMicros: amountMicros.toString() },
        ]);
        const nextReconcileAt = new Date(Date.now() + 5 * 60_000);
        const [inserted] = await tx.$queryRaw<Array<{ id: string }>>`
        WITH acct AS (
          UPDATE model_credit_accounts
          SET "balanceMicros" = "balanceMicros" - ${amountMicros}, "updatedAt" = NOW()
          WHERE "organizationId"=${organizationId} AND "balanceMicros" >= ${amountMicros}
          RETURNING "organizationId"
        ),
        lot AS (
          UPDATE model_credit_lots
          SET "availableMicros" = "availableMicros" - ${amountMicros},
              "usedMicros" = "usedMicros" + ${amountMicros}
          WHERE id=${state.firstLotId} AND "availableMicros" >= ${amountMicros}
            AND EXISTS (SELECT 1 FROM acct)
          RETURNING id
        )
        INSERT INTO model_credit_entries (
          id, "organizationId", source, "amountMicros", pending, "callId", kind, "priceMultiple",
          "userId", "spaceId", "botId", "runId", provider, model, usage,
          allocations, "fundedMicros", "reconciliationState", "nextReconcileAt", "createdAt"
        )
        SELECT
          ${callId}, ${organizationId}, ${source}, ${-amountMicros}, true, ${callId}, ${kind}, ${attribution?.priceMultiple ?? null},
          ${attribution?.userId ?? null}, ${attribution?.spaceId ?? null}, ${attribution?.botId ?? null}, ${attribution?.runId ?? null},
          ${attribution?.provider ?? null}, ${attribution?.model ?? null}, ${usageJson}::jsonb,
          ${allocationsJson}::jsonb, ${amountMicros}, 'pending', ${nextReconcileAt}, ${now}
        WHERE EXISTS (SELECT 1 FROM lot)
        RETURNING id`;
        if (inserted) return inserted.id;
      }

      const existing =
        !state || state.hasExistingCall
          ? await tx.billingEntry.findUnique({ where: { callId } })
          : null;
      if (existing) {
        if (existing.organizationId !== organizationId)
          throw new Error("Model call belongs to another account");
        if (
          attribution &&
          ["userId", "spaceId", "provider", "model"].some((field) => {
            const key = field as "userId" | "spaceId" | "provider" | "model";
            return attribution[key] !== undefined && existing[key] !== attribution[key];
          })
        )
          throw new Error("Model call attribution changed");
        if (attribution?.usage && !isDeepStrictEqual(existing.usage, attribution.usage))
          throw new Error("Model call funding snapshot changed");
        return existing.id;
      }
      if (attribution?.userId && (!state || state.memberBudgetCents != null))
        await enforceMemberBudget(tx, organizationId, attribution.userId, amountMicros, now);
      if (attribution?.userId && state?.modelCreditCapMicros != null)
        await enforceModelCreditCap(tx, attribution.userId, amountMicros);
      let withheldMicros = 0n;
      if (!state?.lotsClean) {
        withheldMicros = await prepareCreditLots(tx, organizationId, now);
        await expireCreditLots(tx, organizationId, now);
      }
      const reserved = await tx.modelCreditAccount.updateMany({
        where: { organizationId, balanceMicros: { gte: amountMicros + withheldMicros } },
        data: { balanceMicros: { decrement: amountMicros } },
      });
      if (reserved.count !== 1) throw new Error(MODEL_CREDITS_EXHAUSTED_ERROR);
      let allocations: CreditAllocation[];
      if (includedRoom === null) {
        allocations = await allocateCreditLots(tx, organizationId, amountMicros, now, { kind });
        if (allocatedMicros(allocations) < amountMicros)
          throw new Error(MODEL_CREDITS_EXHAUSTED_ERROR);
      } else {
        const included = await allocateCreditLots(
          tx,
          organizationId,
          includedRoom < amountMicros ? includedRoom : amountMicros,
          now,
          { kind, funding: "included" },
        );
        const rest = amountMicros - allocatedMicros(included);
        allocations = [
          ...included,
          ...(await allocateCreditLots(tx, organizationId, rest, now, { kind, funding: "bought" })),
        ];
        // The wallet held enough, so what no lot could pay is what the limit kept from it.
        if (allocatedMicros(allocations) < amountMicros) throw new BillingKindLimitError();
      }
      return (
        await tx.billingEntry.create({
          data: {
            ...attribution,
            ...(attribution?.usage ? { usage: JSON.parse(JSON.stringify(attribution.usage)) } : {}),
            createdAt: now,
            id: callId,
            callId,
            kind,
            source,
            organizationId,
            amountMicros: -amountMicros,
            pending: true,
            allocations,
            fundedMicros: allocatedMicros(allocations),
            reconciliationState: "pending",
            nextReconcileAt: new Date(Date.now() + 5 * 60_000),
          },
        })
      ).id;
    }, CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS);
    if (grantedLot) {
      markConfirmedPlanLot(prisma, organizationId, grantedLot.lotId, grantedLot.targetMicros);
    }
    return id;
  };

  const reserved = await attempt(true);
  if (reserved) return reserved;
  // Account row does not exist yet: ensure any unified plan allowance creates it before retrying.
  await ensureUnifiedPlanAllowance(prisma, organizationId, now);
  return attempt(false);
}

/** The caller can combine usage insertion and settlement in the same transaction. */
export async function settleCreditsTx(
  tx: Prisma.TransactionClient,
  reservationId: string,
  costUsd: number | null,
  reconcile = false,
  now = new Date(),
) {
  if (costUsd === null) return;
  if (!Number.isFinite(costUsd) || costUsd < 0) throw new Error("Invalid model cost");
  const scope = await tx.billingEntry.findUnique({ where: { id: reservationId } });
  if (!scope) return;
  await lockRows(tx, { model_credit_accounts: scope.organizationId });
  await lockRows(tx, { model_credit_entries: reservationId });
  const withheldMicros = await prepareCreditLots(tx, scope.organizationId, now);
  await expireCreditLots(tx, scope.organizationId, now);
  const entry = await tx.billingEntry.findUnique({ where: { id: reservationId } });
  if (!entry || (!entry.pending && !reconcile)) return;
  const cost = chargeMicros(costUsd, entry.kind);
  const previous = entry.unbilledMicros - entry.amountMicros;
  if (!entry.pending && cost === previous) return;
  let unbilledMicros = entry.unbilledMicros;
  let allocations = storedCreditAllocations(entry);
  const difference = previous - cost;
  if (difference > 0n) {
    // Reverse the unbilled portion before refunding any actual wallet debit.
    unbilledMicros = difference >= unbilledMicros ? 0n : unbilledMicros - difference;
    const unfunded = previous - allocatedMicros(allocations);
    const refund = difference - (unfunded > 0n ? unfunded : 0n);
    if (refund > 0n) allocations = await returnCreditLots(tx, allocations, refund, now);
  } else if (difference < 0n) {
    const extra = await allocateExtraCharge(tx, entry, -difference, now);
    allocations.push(...extra);
    const shortfall = -difference - allocatedMicros(extra);
    if (
      shortfall > 0n &&
      (await eligibleLotTotals(tx, entry.organizationId, entry.kind, now)).excluded > 0n
    )
      unbilledMicros += shortfall;
  }
  const amountMicros = unbilledMicros - cost;
  await tx.billingEntry.update({
    where: { id: reservationId },
    data: {
      pending: false,
      amountMicros,
      unbilledMicros,
      allocations,
      fundedMicros: allocatedMicros(allocations),
    },
  });
  await tx.modelCreditAccount.update({
    where: { organizationId: entry.organizationId },
    data: { balanceMicros: { increment: amountMicros - entry.amountMicros } },
  });
  await syncLotBalance(tx, entry.organizationId, withheldMicros);
}

/**
 * Pays a charge above the hold as reservation does: included credits only up to what the kind's
 * limit leaves in the entry's period, bought credits beyond. What neither pays stays unfunded.
 */
async function allocateExtraCharge(
  tx: Prisma.TransactionClient,
  entry: { organizationId: string; kind: string; createdAt: Date },
  amountMicros: bigint,
  now: Date,
) {
  const kind = entry.kind as BillingKind;
  const billing = kindHasLimit(kind)
    ? billingSnapshot(
        await tx.billingAccount.findUnique({ where: { organizationId: entry.organizationId } }),
      )
    : null;
  const room =
    billing && (await includedKindRoom(tx, entry.organizationId, kind, billing, entry.createdAt));
  if (room == null)
    return allocateCreditLots(tx, entry.organizationId, amountMicros, now, { kind });
  const included = await allocateCreditLots(
    tx,
    entry.organizationId,
    room < amountMicros ? room : amountMicros,
    now,
    { kind, funding: "included" },
  );
  const rest = amountMicros - allocatedMicros(included);
  return [
    ...included,
    ...(await allocateCreditLots(tx, entry.organizationId, rest, now, { kind, funding: "bought" })),
  ];
}

/** Unknown usage leaves a visible hold; no timeout can invent a zero-cost result. */
export function settleCredits(
  prisma: PrismaClient,
  reservationId: string,
  costUsd: number | null,
  now = new Date(),
) {
  return prisma.$transaction(
    (tx) => settleCreditsTx(tx, reservationId, costUsd, false, now),
    CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS,
  );
}

/** A provider cost, the reconciler's last resort, or a proven pre-generation stop is final. */
export function hasFinalModelCost(
  usage: Pick<AgentUsage, "costUsd" | "costSource" | "usageSource">,
): boolean {
  return (
    usage.costUsd != null &&
    Number.isFinite(usage.costUsd) &&
    usage.costUsd >= 0 &&
    (usage.costSource === "provider-reported" ||
      usage.costSource === "deployment-tariff" ||
      usage.costSource === "free-endpoint" ||
      usage.costSource === RECONCILED_ESTIMATE_COST_SOURCE ||
      (usage.costUsd === 0 &&
        ["not-started", "provider-rejected"].includes(usage.usageSource ?? "")))
  );
}

/** Persist a receipt before attempting the canonical usage + settlement transaction. */
export async function recordCreditReceipt(
  prisma: PrismaClient,
  id: string,
  usage: AgentUsage | null,
) {
  if (!usage) return;
  await prisma.billingEntry.updateMany({
    where: { id, pending: true },
    data: {
      usage: JSON.parse(JSON.stringify(usage)),
      ...(usage.providerRequestId ? { providerRequestId: usage.providerRequestId } : {}),
    },
  });
  if (
    usage.costUsd === 0 &&
    (usage.usageSource === "not-started" || usage.usageSource === "provider-rejected")
  )
    await prisma.$transaction(async (tx) => {
      await settleCreditsTx(tx, id, 0);
      await tx.billingEntry.updateMany({
        where: { id, reconciliationState: "pending" },
        data: { nextReconcileAt: new Date() },
      });
    }, CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS);
}

/** The background reconciler calls this when no new invoice arrives. */
export async function expireModelCredits(
  prisma: PrismaClient,
  organizationId: string,
  now = new Date(),
) {
  await prisma.$transaction(async (tx) => {
    await lockRows(tx, { model_credit_accounts: organizationId });
    const account = await tx.modelCreditAccount.findUnique({ where: { organizationId } });
    if (!account) return;
    await prepareCreditLots(tx, organizationId, now);
    await expireCreditLots(tx, organizationId, now);
  }, CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS);
}

/** Reconciles every purchase the provider lists; true when a new one added credits. */
export async function syncCreditPurchases(
  prisma: PrismaClient,
  organizationId: string,
  load: () => Promise<BillingCreditPurchase[]>,
) {
  await creditAccount(prisma, organizationId);
  // Numbered before the provider read starts, so a later read always carries a larger number.
  const { purchaseReadsStarted: read } = await prisma.modelCreditAccount.update({
    where: { organizationId },
    data: { purchaseReadsStarted: { increment: 1 } },
    select: { purchaseReadsStarted: true },
  });
  let added = false;
  for (const purchase of await load()) {
    if ((await reconcileCreditPurchase(prisma, organizationId, purchase, new Date(), read)) > 0)
      added = true;
  }
  // Only a read that applied everything it saw, even nothing, retires the reads before it.
  await prisma.modelCreditAccount.updateMany({
    where: { organizationId, purchaseReadApplied: { lt: read } },
    data: { purchaseReadApplied: read },
  });
  return added;
}
