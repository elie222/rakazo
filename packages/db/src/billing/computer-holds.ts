import { DevSandboxSizeSchema } from "@rakazo/contracts";
import {
  ClientError,
  MODEL_CREDIT_CAP_REACHED_ERROR,
  MODEL_CREDITS_EXHAUSTED_ERROR,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import {
  billingConfiguration,
  computerHourPriceMicros,
  longestHoldSeconds,
} from "./billing-configuration.js";
import {
  fundableCreditMicros,
  MICROS_PER_DOLLAR,
  reserveCredits,
  settleCreditsTx,
} from "./model-credits.js";

/** A run's holds renew once less than this is left. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** A run that could not renew stops this long before its holds run out, so it saves in time. */
const STOP_BEFORE_MS = 60_000;
/** The longest hold where the deployment sets none. */
const DEFAULT_LONGEST_HOLD_SECONDS = 60 * 60;
/** A computer starts only when this much of its time can be funded. */
const START_MIN_SECONDS = 5 * 60;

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
export type ComputerTime = { usedUp: boolean; checkAt: Date };

/** The ledger call a run's hold starting at `from` is reserved under; renewals add their start. */
const holdCallId = (run: RunKey, from: Date) => {
  const base = `computer:${run.computerId}:${run.startedAt.getTime()}`;
  return from.getTime() === run.startedAt.getTime() ? base : `${base}:${from.getTime()}`;
};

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

/** Where the deployment bills credits under a billing configuration, the Space's organization. */
async function chargedOrganization(prisma: PrismaClient, spaceId: string | null) {
  if (!spaceId || !billingConfiguration()) return null;
  const space = await prisma.space.findUnique({
    where: { id: spaceId },
    select: { organizationId: true },
  });
  if (!space) return null;
  const settings = await prisma.deploymentSettings.findUnique({
    where: { id: "default" },
    select: { modelCreditsEnabled: true },
  });
  return settings?.modelCreditsEnabled ? space.organizationId : null;
}

async function fundedSeconds(
  prisma: PrismaClient,
  organizationId: string,
  userId: string | null,
  hourMicros: number,
) {
  const fundable = await fundableCreditMicros(prisma, "computer", organizationId, userId ?? "");
  // A micro less, so rounding the reservation up never asks for more than there is.
  return Math.max(0, Math.floor((Number(fundable - 1n) * 3600) / hourMicros));
}

function isRefusal(error: unknown) {
  return (
    error instanceof ClientError ||
    (error instanceof Error &&
      [MODEL_CREDITS_EXHAUSTED_ERROR, MODEL_CREDIT_CAP_REACHED_ERROR].includes(error.message))
  );
}

/**
 * Refuses to start a computer billed at `hourMicros` an hour when its organization cannot fund a
 * few minutes of it for this member. Nothing is checked where computers are not charged.
 */
export async function computerStartFunded(
  prisma: PrismaClient,
  scope: { spaceId: string; userId: string },
  hourMicros: number,
): Promise<boolean> {
  if (hourMicros <= 0) return true;
  return runAsSystem("check an organization can fund computer time", async () => {
    const organizationId = await chargedOrganization(prisma, scope.spaceId);
    if (!organizationId) return true;
    const seconds = await fundedSeconds(prisma, organizationId, scope.userId, hourMicros);
    return seconds >= START_MIN_SECONDS;
  });
}

/**
 * Holds the next stretch of a run, from where its holds end: the time it already ran past them
 * plus up to the longest hold, as much as can be funded. Concurrent renewals reserve the same
 * call and only one moves the hold, by what that call reserved. Returns how far the holds reach.
 */
async function extendHold(
  prisma: PrismaClient,
  run: HeldRun,
  organizationId: string,
  now: Date,
): Promise<Date> {
  const hourMicros = Number(run.hourlyPriceMicros);
  const callId = holdCallId(run, run.heldUntil);
  const overdue = Math.max(0, Math.ceil((now.getTime() - run.heldUntil.getTime()) / 1000));
  const longest = (longestHoldSeconds("computer") ?? DEFAULT_LONGEST_HOLD_SECONDS) + overdue;
  const seconds = Math.min(
    longest,
    await fundedSeconds(prisma, organizationId, run.userId, hourMicros),
  );
  if (seconds < 1) return run.heldUntil;
  try {
    await reserveCredits(
      prisma,
      "computer",
      organizationId,
      (seconds * hourMicros) / 3600 / MICROS_PER_DOLLAR,
      {
        callId,
        userId: run.userId ?? undefined,
        spaceId: run.spaceId ?? undefined,
        provider: run.kind,
        model: run.size ?? undefined,
      },
      now,
    );
  } catch (error) {
    if (isRefusal(error)) return run.heldUntil;
    throw error;
  }
  // A concurrent renewal from the same point may have reserved less under this call first: the
  // hold reaches only as far as what was actually reserved.
  const entry = await prisma.billingEntry.findUnique({
    where: { id: callId },
    select: { amountMicros: true, pending: true },
  });
  if (!entry?.pending) return run.heldUntil;
  const reserved = Math.floor((Number(-entry.amountMicros) * 3600) / hourMicros);
  const heldUntil = new Date(run.heldUntil.getTime() + reserved * 1000);
  const moved = await prisma.computerRun.updateMany({
    where: { computerId: run.computerId, startedAt: run.startedAt, heldUntil: run.heldUntil },
    data: { heldUntil },
  });
  if (moved.count) return heldUntil;
  const current = await prisma.computerRun.findUnique({
    where: { computerId_startedAt: { computerId: run.computerId, startedAt: run.startedAt } },
    select: { heldUntil: true },
  });
  return current?.heldUntil ?? run.heldUntil;
}

function timeLeft(heldUntil: Date, now: Date): ComputerTime {
  const left = heldUntil.getTime() - now.getTime();
  if (left <= STOP_BEFORE_MS) return { usedUp: true, checkAt: now };
  return {
    usedUp: false,
    checkAt: new Date(
      heldUntil.getTime() - (left > RENEW_BEFORE_MS ? RENEW_BEFORE_MS : STOP_BEFORE_MS),
    ),
  };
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
      select: { spaceId: true },
    });
    const organizationId = await chargedOrganization(prisma, row?.spaceId ?? null);
    if (!organizationId) return null;
    const claimed = await prisma.computerRun.updateMany({
      where: { ...key, endedAt: null, hourlyPriceMicros: null, ownConnection: false },
      data: { hourlyPriceMicros: BigInt(hourMicros), billedFrom: from, heldUntil: from },
    });
    if (!claimed.count) return null;
    const held = await prisma.computerRun.findUniqueOrThrow({
      where: { computerId_startedAt: key },
      select: RUN_SELECT,
    });
    return timeLeft(await extendHold(prisma, held as HeldRun, organizationId, now), now);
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
    if (run.heldUntil.getTime() - now.getTime() > RENEW_BEFORE_MS)
      return timeLeft(run.heldUntil, now);
    const organizationId = await chargedOrganization(prisma, run.spaceId);
    // Billing was turned off since it started: the run is no longer limited.
    if (!organizationId) return null;
    return timeLeft(await extendHold(prisma, run as HeldRun, organizationId, now), now);
  });
}

/**
 * Settles the run's holds in the order they were reserved; the last takes any time past them.
 * Only holds still pending are touched, so settling again changes nothing.
 */
async function settleHoldsTx(tx: Prisma.TransactionClient, run: RunKey, micros: number) {
  const base = holdCallId(run, run.startedAt);
  const entries = await tx.billingEntry.findMany({
    where: { OR: [{ id: base }, { id: { startsWith: `${base}:` } }], pending: true },
    select: { id: true, amountMicros: true },
    orderBy: { createdAt: "asc" },
  });
  let left = micros;
  for (const [index, entry] of entries.entries()) {
    const held = Number(-entry.amountMicros);
    const charged = index === entries.length - 1 ? left : Math.min(left, held);
    left -= charged;
    await settleCreditsTx(tx, entry.id, charged / MICROS_PER_DOLLAR);
    await tx.billingEntry.updateMany({
      where: { id: entry.id },
      data: { reconciliationState: "complete", nextReconcileAt: null },
    });
  }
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
      await prisma.$transaction((tx) => settleRunTx(tx, { computerId, startedAt }));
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
  if (!run || run.settledAt || run.hourlyPriceMicros === null) return settleHoldsTx(tx, key, 0);
  if (!run.endedAt) return;
  const from = run.billedFrom ?? run.startedAt;
  const seconds = Math.max(0, run.endedAt.getTime() - from.getTime()) / 1000;
  await settleHoldsTx(tx, key, Math.ceil((seconds * Number(run.hourlyPriceMicros)) / 3600));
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
  await prisma.$transaction((tx) => settleRunTx(tx, key));
  return null;
}
