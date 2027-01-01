import type { ByokInterval, ByokTier } from "@rakazo/contracts";
import { ByokTierSchema, DevSandboxSizeSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import { CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import {
  activeFreeByokTier,
  byokFreeUntil,
  FREE_BYOK_ACCOUNT_SELECT,
  hasBillingAccess,
  needsBillingPortal,
} from "./billing.js";
import {
  billingConfiguration,
  byokTierComputerSize,
  byokTierTerms,
  computerHourPriceMicros,
  isUnifiedPlanSubscription,
} from "./billing-configuration.js";
import { fundableCreditMicros } from "./model-credits.js";
import { unifiedPlanAllowanceWindow } from "./plan-allowance.js";
import type { HeldTime } from "./timed-holds.js";
import {
  chargedOrganization,
  extendTimedHold,
  fundedSeconds,
  heldTimeLeft,
  holdNeedsNoRenewal,
  settleTimedHoldsTx,
  timedCostMicros,
  timedHoldEndsAt,
} from "./timed-holds.js";

/** A computer starts only when this much of its time can be funded. */
export const COMPUTER_START_MIN_SECONDS = 5 * 60;
const LEGACY_RECHECK_MS = 15 * 60_000;
const LEGACY_STOP_BEFORE_SECONDS = 60;
const MICROS_PER_CENT = 10_000n;

function calendarMonthWindow(now: Date): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

/**
 * Remaining monthly computer allowance for an organization on a legacy own-key subscription
 * ($15/$49/$99/$199) or an active free own-key period. Unified plans, trials, and credit plans
 * draw from their credit lots instead, so this returns null for them.
 */
export async function legacyComputerAllowanceLeft(
  prisma: PrismaClient,
  organizationId: string,
  now = new Date(),
): Promise<{ remainingMicros: bigint; resetsAt: Date } | null> {
  if (!billingConfiguration()) return null;
  if (typeof prisma.billingAccount?.findUnique !== "function") return null;
  return runAsSystem("check legacy own-key computer allowance", async () => {
    const [billing, credits] = await Promise.all([
      prisma.billingAccount.findUnique({
        where: { organizationId },
        select: {
          status: true,
          byokTier: true,
          byokInterval: true,
          byokPriceCents: true,
          creditAmountCents: true,
          currentPeriodStartsAt: true,
          currentPeriodEndsAt: true,
        },
      }),
      prisma.modelCreditAccount.findUnique({
        where: { organizationId },
        select: { ...FREE_BYOK_ACCOUNT_SELECT, byokFreeUntil: true },
      }),
    ]);

    let tier: ByokTier | null = null;
    let window: { start: Date; end: Date } | null = null;
    if (
      billing?.status === "active" &&
      !billing.creditAmountCents &&
      !isUnifiedPlanSubscription(billing)
    ) {
      tier = ByokTierSchema.catch("standard").parse(billing.byokTier ?? "standard");
      const interval: ByokInterval = billing.byokInterval === "year" ? "year" : "month";
      window =
        billing.currentPeriodStartsAt && billing.currentPeriodEndsAt
          ? unifiedPlanAllowanceWindow(
              billing.currentPeriodStartsAt,
              billing.currentPeriodEndsAt,
              interval,
              now,
            )
          : calendarMonthWindow(now);
    } else if (
      !hasBillingAccess(billing?.status ?? null) &&
      !needsBillingPortal(billing?.status ?? null)
    ) {
      const freeTier = activeFreeByokTier(credits, billing?.status ?? null, now);
      if (freeTier || (credits && byokFreeUntil(credits, now))) {
        tier = freeTier?.tier ?? "standard";
        window = calendarMonthWindow(now);
      }
    }
    if (!tier || !window) return null;

    const terms = byokTierTerms(tier);
    const allowanceCents = terms?.computerAllowanceCents ?? terms?.limits.computer ?? 0;
    if (allowanceCents <= 0) return null;

    const rows = await prisma.$queryRaw<Array<{ size: string | null; seconds: number }>>`
      SELECT cr.size,
             COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (
               LEAST(COALESCE(cr."billedFrom", cr."endedAt", ${now}), ${now}) - GREATEST(cr."startedAt", ${window.start})
             )))), 0)::double precision AS seconds
      FROM computer_runs cr
      JOIN spaces s ON s.id = cr."spaceId"
      WHERE s."organizationId" = ${organizationId}
        AND cr."ownConnection" = false
        AND COALESCE(cr."billedFrom", cr."endedAt", ${now}) > ${window.start}
        AND cr."startedAt" < ${now}
      GROUP BY cr.size`;

    let usedMicros = 0n;
    const defaultSize = byokTierComputerSize(tier);
    for (const row of rows) {
      if (!row.seconds || row.seconds <= 0) continue;
      const parsed = DevSandboxSizeSchema.safeParse(row.size).data ?? defaultSize;
      const price = computerHourPriceMicros(parsed) ?? 0;
      if (price > 0) usedMicros += BigInt(Math.ceil((row.seconds / 3600) * price));
    }
    const allowanceMicros = BigInt(allowanceCents) * MICROS_PER_CENT;
    const remainingMicros = allowanceMicros > usedMicros ? allowanceMicros - usedMicros : 0n;
    return { remainingMicros, resetsAt: window.end };
  });
}

/** Total computer funds available now (credit ledger + any legacy own-key computer allowance). */
export async function fundableComputerAllowance(
  prisma: PrismaClient,
  organizationId: string,
  userId: string,
  now = new Date(),
): Promise<{ fundsMicros: bigint; resetsAt: Date | null }> {
  const [ledgerMicros, legacy] = await Promise.all([
    fundableCreditMicros(prisma, "computer", organizationId, userId, now),
    legacyComputerAllowanceLeft(prisma, organizationId, now),
  ]);
  return {
    fundsMicros: ledgerMicros + (legacy?.remainingMicros ?? 0n),
    resetsAt: legacy?.resetsAt ?? null,
  };
}

type RunKey = { computerId: string; startedAt: Date };
type HeldRun = RunKey & {
  spaceId: string | null;
  userId: string | null;
  kind: string;
  size: string | null;
  hourlyPriceMicros: bigint;
  heldUntil: Date;
};

/**
 * Whether the run's time is used up, and when to look again. Renewing near the end moves the
 * limit out when the organization has more to spend.
 */
export type ComputerTime = HeldTime;

/** The ledger call a run's first hold is reserved under; renewals add their start. */
const runHoldBase = (run: RunKey) => `computer:${run.computerId}:${run.startedAt.getTime()}`;

const RUN_SELECT = {
  computerId: true,
  startedAt: true,
  spaceId: true,
  userId: true,
  kind: true,
  size: true,
  hourlyPriceMicros: true,
  heldUntil: true,
} as const;

/**
 * Refuses to start a computer billed at `hourMicros` an hour when its organization cannot fund a
 * few minutes of it for this member. Nothing is checked where computers are not charged.
 */
export async function computerStartFunded(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string },
  hourMicros: number,
): Promise<boolean> {
  const seconds = await computerFundedSeconds(prisma, scope, hourMicros);
  return seconds === null || seconds >= COMPUTER_START_MIN_SECONDS;
}

/** How many seconds of computer time the organization can fund now; null where none is charged. */
export async function computerFundedSeconds(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string },
  hourMicros: number,
): Promise<number | null> {
  if (hourMicros <= 0) return null;
  return runAsSystem("check what computer time an organization can fund", async () => {
    const organizationId = await chargedOrganization(prisma, scope.spaceId);
    if (!organizationId) return null;
    const [legacy, ledgerSeconds] = await Promise.all([
      legacyComputerAllowanceLeft(prisma, organizationId),
      fundedSeconds(prisma, "computer", organizationId, scope.userId, hourMicros),
    ]);
    const legacySeconds =
      legacy && legacy.remainingMicros > 0n
        ? Math.floor((Number(legacy.remainingMicros) * 3600) / hourMicros)
        : 0;
    return legacySeconds + ledgerSeconds;
  });
}

/** Where a computer's running stretch stops unless its hold renews; null for one not held. */
export async function computerRunEndsAt(
  prisma: PrismaClient,
  computerId: string,
): Promise<Date | null> {
  const run = await runAsSystem("read a computer's credit hold", () =>
    prisma.computerRun.findFirst({
      where: { computerId, endedAt: null, heldUntil: { not: null } },
      orderBy: { startedAt: "desc" },
      select: { heldUntil: true },
    }),
  );
  return run?.heldUntil ? timedHoldEndsAt(run.heldUntil) : null;
}

/** Holds the run's next stretch; returns how far its holds reach. */
function extendHold(prisma: PrismaClient, run: HeldRun, organizationId: string, now: Date) {
  const key = { computerId: run.computerId, startedAt: run.startedAt };
  return extendTimedHold(
    prisma,
    {
      kind: "computer",
      base: runHoldBase(run),
      origin: run.startedAt,
      heldUntil: run.heldUntil,
      hourMicros: Number(run.hourlyPriceMicros),
      organizationId,
      userId: run.userId,
      spaceId: run.spaceId,
      provider: run.kind,
      model: run.size,
    },
    now,
    async (from, to) => {
      const moved = await prisma.computerRun.updateMany({
        where: { ...key, heldUntil: from },
        data: { heldUntil: to },
      });
      if (moved.count) return to;
      const current = await prisma.computerRun.findUnique({
        where: { computerId_startedAt: key },
        select: { heldUntil: true },
      });
      return current?.heldUntil ?? from;
    },
  );
}

/**
 * Charges a run to the credit ledger at `hourMicros` an hour from `from`: it holds as much as can
 * be funded, up to the longest hold, and its time limit is where the hold ends. Null when the run
 * is not charged there or is charged already.
 */
export async function holdComputerRun(
  prisma: PrismaClient,
  run: RunKey,
  hourMicros: number,
  now = new Date(),
  from = run.startedAt,
): Promise<ComputerTime | null> {
  if (hourMicros <= 0) return null;
  return runAsSystem("hold a computer run's time on the credit ledger", async () => {
    const key = { computerId: run.computerId, startedAt: run.startedAt };
    const row = await prisma.computerRun.findUnique({
      where: { computerId_startedAt: key },
      select: { spaceId: true, endedAt: true, hourlyPriceMicros: true, ownConnection: true },
    });
    if (!row || row.endedAt || row.hourlyPriceMicros !== null || row.ownConnection) return null;
    const organizationId = await chargedOrganization(prisma, row.spaceId);
    if (!organizationId) return null;
    const legacy = await legacyComputerAllowanceLeft(prisma, organizationId, now);
    if (legacy && legacy.remainingMicros > 0n) {
      const legacySeconds = Math.floor((Number(legacy.remainingMicros) * 3600) / hourMicros);
      if (legacySeconds > LEGACY_STOP_BEFORE_SECONDS) {
        return {
          usedUp: false,
          checkAt: new Date(
            now.getTime() +
              Math.min((legacySeconds - LEGACY_STOP_BEFORE_SECONDS) * 1000, LEGACY_RECHECK_MS),
          ),
        };
      }
    }
    const claimed = await prisma.computerRun.updateMany({
      where: { ...key, endedAt: null, hourlyPriceMicros: null, ownConnection: false },
      data: { hourlyPriceMicros: BigInt(hourMicros), billedFrom: from, heldUntil: from },
    });
    if (!claimed.count) return null;
    const held = await prisma.computerRun.findUniqueOrThrow({
      where: { computerId_startedAt: key },
      select: RUN_SELECT,
    });
    return heldTimeLeft(await extendHold(prisma, held as HeldRun, organizationId, now), now);
  });
}

/**
 * The time left on the computer's running stretch, renewing its hold when it nears the end. A
 * hosted stretch nothing charges yet, one an older release started or whose first hold failed,
 * is charged at `hourMicros` from now on. Null when the stretch is not charged to the ledger.
 */
export async function computerTimeLeft(
  prisma: PrismaClient,
  computerId: string,
  now = new Date(),
  hourMicros = 0,
): Promise<ComputerTime | null> {
  return runAsSystem("renew a computer run's hold on the credit ledger", async () => {
    const run = await prisma.computerRun.findFirst({
      where: { computerId, endedAt: null },
      orderBy: { startedAt: "desc" },
      select: { ...RUN_SELECT, ownConnection: true },
    });
    if (!run || run.ownConnection) return null;
    if (run.hourlyPriceMicros === null || !run.heldUntil) {
      if (hourMicros <= 0) return null;
      // The size the run recorded, when it confirmed one, prices it closer than the caller can.
      const size = DevSandboxSizeSchema.safeParse(run.size).data;
      const price = (size && computerHourPriceMicros(size)) || hourMicros;
      return holdComputerRun(prisma, run, price, now, now);
    }
    if (holdNeedsNoRenewal(run.heldUntil, now)) return heldTimeLeft(run.heldUntil, now);
    const organizationId = await chargedOrganization(prisma, run.spaceId);
    // Billing was turned off since it started: the run is no longer limited.
    if (!organizationId) return null;
    return heldTimeLeft(await extendHold(prisma, run as HeldRun, organizationId, now), now);
  });
}

/**
 * Charges the computer's ended runs their exact running time at the price each started at. Runs
 * that were never charged to the ledger, or already settled, are left alone.
 */
export async function settleComputerRuns(prisma: PrismaClient, computerId: string) {
  await runAsSystem("settle a computer's runs on the credit ledger", async () => {
    const ended = await prisma.computerRun.findMany({
      where: {
        computerId,
        endedAt: { not: null },
        settledAt: null,
        hourlyPriceMicros: { not: null },
      },
      select: { startedAt: true },
    });
    for (const { startedAt } of ended)
      await prisma.$transaction(
        (tx) => settleRunTx(tx, { computerId, startedAt }),
        CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS,
      );
  });
}

async function settleRunTx(tx: Prisma.TransactionClient, key: RunKey) {
  const [run] = await tx.$queryRaw<
    Array<{
      startedAt: Date;
      billedFrom: Date | null;
      endedAt: Date | null;
      hourlyPriceMicros: bigint | null;
      settledAt: Date | null;
    }>
  >`SELECT "startedAt", "billedFrom", "endedAt", "hourlyPriceMicros", "settledAt" FROM computer_runs
    WHERE "computerId" = ${key.computerId} AND "startedAt" = ${key.startedAt}::timestamp(3) FOR UPDATE`;
  // A run settled already, or never recorded, has only stray holds left: return them.
  if (!run || run.settledAt || run.hourlyPriceMicros === null)
    return settleTimedHoldsTx(tx, runHoldBase(key), 0);
  if (!run.endedAt) return;
  const from = run.billedFrom ?? run.startedAt;
  const seconds = (run.endedAt.getTime() - from.getTime()) / 1000;
  await settleTimedHoldsTx(tx, runHoldBase(key), timedCostMicros(seconds, run.hourlyPriceMicros));
  await tx.computerRun.updateMany({
    where: { computerId: key.computerId, startedAt: key.startedAt },
    data: { settledAt: new Date() },
  });
}

/**
 * Settles a computer hold no run settled: its run's exact time once the run has ended, nothing
 * when the run settled already or is gone. Returns when to look again while the run is open;
 * the run reconciler ends it once its computer stops. Runs as system.
 */
export async function reconcileComputerHold(
  prisma: PrismaClient,
  callId: string,
  now = new Date(),
): Promise<Date | null> {
  const [, computerId, startedAtMs] = callId.split(":");
  const startedAt = new Date(Number(startedAtMs));
  if (!computerId || Number.isNaN(startedAt.getTime())) throw new Error("Unknown computer hold");
  const key = { computerId, startedAt };
  const run = await prisma.computerRun.findUnique({
    where: { computerId_startedAt: key },
    select: { endedAt: true, settledAt: true, heldUntil: true },
  });
  if (run && !run.endedAt && !run.settledAt)
    return new Date(Math.max(now.getTime() + 10 * 60_000, run.heldUntil?.getTime() ?? 0));
  await prisma.$transaction((tx) => settleRunTx(tx, key), CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS);
  return null;
}
