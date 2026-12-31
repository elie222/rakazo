import type { BillingKind } from "@rakazo/contracts";
import {
  ClientError,
  MODEL_CREDIT_CAP_REACHED_ERROR,
  MODEL_CREDITS_EXHAUSTED_ERROR,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { billingConfiguration, longestHoldSeconds } from "./billing-configuration.js";
import {
  fundableCreditMicros,
  MICROS_PER_DOLLAR,
  reserveCredits,
  settleCreditsTx,
} from "./model-credits.js";

/** A hold renews once less than this is left. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** An action that could not renew stops this long before its holds run out, so it ends in time. */
const STOP_BEFORE_MS = 60_000;
/** The longest hold where the deployment sets none. */
const DEFAULT_LONGEST_HOLD_SECONDS = 60 * 60;

/** Kinds of unknown length, held a stretch at a time and charged their exact duration. */
type TimedKind = Extract<BillingKind, "computer" | "meeting" | "telephony">;

/**
 * Whether the action's time is used up, and when to look again. Renewing near the end moves the
 * limit out when the organization has more to spend.
 */
export type HeldTime = { usedUp: boolean; checkAt: Date };

/** One action's holds: the ledger calls `base` and `base:<ms>` for each renewal from `<ms>`. */
type TimedHold = {
  kind: TimedKind;
  base: string;
  /** The start `base` names; a hold from any other time adds that time to it. */
  origin: Date;
  heldUntil: Date;
  hourMicros: number;
  organizationId: string;
  userId: string | null;
  spaceId: string | null;
  botId?: string | null;
  provider: string;
  model?: string | null;
};

/** The ledger call the hold starting at `from` is reserved under. */
const timedHoldCallId = (hold: Pick<TimedHold, "base" | "origin">, from: Date) =>
  from.getTime() === hold.origin.getTime() ? hold.base : `${hold.base}:${from.getTime()}`;

/** Where the deployment bills credits under a billing configuration, the Space's organization. */
export async function chargedOrganization(
  prisma: PrismaClient | Prisma.TransactionClient,
  spaceId: string | null,
) {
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

/** How many seconds at `hourMicros` an hour the organization can fund now for this member. */
export async function fundedSeconds(
  prisma: PrismaClient,
  kind: TimedKind,
  organizationId: string,
  userId: string | null,
  hourMicros: number,
) {
  const fundable = await fundableCreditMicros(prisma, kind, organizationId, userId ?? "");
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
 * Holds the next stretch from where the holds end: the time the action already ran past them plus
 * up to the longest hold, as much as can be funded. Concurrent renewals reserve the same call and
 * only one moves the hold, by what that call reserved: `move` sets the action's `heldUntil` only
 * while it is still `from`, and returns how far it reaches now.
 */
export async function extendTimedHold(
  prisma: PrismaClient,
  hold: TimedHold,
  now: Date,
  move: (from: Date, to: Date) => Promise<Date>,
): Promise<Date> {
  const callId = timedHoldCallId(hold, hold.heldUntil);
  const overdue = Math.max(0, Math.ceil((now.getTime() - hold.heldUntil.getTime()) / 1000));
  const longest = (longestHoldSeconds(hold.kind) ?? DEFAULT_LONGEST_HOLD_SECONDS) + overdue;
  const seconds = Math.min(
    longest,
    await fundedSeconds(prisma, hold.kind, hold.organizationId, hold.userId, hold.hourMicros),
  );
  if (seconds < 1) return hold.heldUntil;
  try {
    await reserveCredits(
      prisma,
      hold.kind,
      hold.organizationId,
      (seconds * hold.hourMicros) / 3600 / MICROS_PER_DOLLAR,
      {
        callId,
        userId: hold.userId ?? undefined,
        spaceId: hold.spaceId ?? undefined,
        botId: hold.botId ?? undefined,
        provider: hold.provider,
        model: hold.model ?? undefined,
      },
      now,
    );
  } catch (error) {
    if (isRefusal(error)) return hold.heldUntil;
    throw error;
  }
  // A concurrent renewal from the same point may have reserved less under this call first: the
  // hold reaches only as far as what was actually reserved.
  const entry = await prisma.billingEntry.findUnique({
    where: { id: callId },
    select: { amountMicros: true, pending: true },
  });
  if (!entry?.pending) return hold.heldUntil;
  const reserved = Math.floor((Number(-entry.amountMicros) * 3600) / hold.hourMicros);
  return move(hold.heldUntil, new Date(hold.heldUntil.getTime() + reserved * 1000));
}

export function heldTimeLeft(heldUntil: Date, now: Date): HeldTime {
  const left = heldUntil.getTime() - now.getTime();
  if (left <= STOP_BEFORE_MS) return { usedUp: true, checkAt: now };
  return {
    usedUp: false,
    checkAt: new Date(
      heldUntil.getTime() - (left > RENEW_BEFORE_MS ? RENEW_BEFORE_MS : STOP_BEFORE_MS),
    ),
  };
}

/** Where an action held until `heldUntil` stops unless its hold renews, for its countdown. */
export function timedHoldEndsAt(heldUntil: Date): Date {
  return new Date(heldUntil.getTime() - STOP_BEFORE_MS);
}

/** Whether the hold is far enough from its end that it needs no renewal yet. */
export function holdNeedsNoRenewal(heldUntil: Date, now: Date) {
  return heldUntil.getTime() - now.getTime() > RENEW_BEFORE_MS;
}

/**
 * Pending holds belonging to one action. Constraining `reconciliationState` lets PostgreSQL scan
 * the `(reconciliationState, nextReconcileAt)` index instead of a parallel sequential scan across
 * the whole ledger for the `LIKE` prefix match.
 */
export const pendingTimedHoldsWhere = (base: string): Prisma.BillingEntryWhereInput => ({
  OR: [{ id: base }, { id: { startsWith: `${base}:` } }],
  pending: true,
  reconciliationState: { in: ["pending", "needs_review"] },
});

/**
 * Settles an action's holds in the order they were reserved; the last takes any time past them.
 * Only holds still pending are touched, so settling again changes nothing.
 */
export async function settleTimedHoldsTx(
  tx: Prisma.TransactionClient,
  base: string,
  micros: number,
) {
  const entries = await tx.billingEntry.findMany({
    where: pendingTimedHoldsWhere(base),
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

/** What `seconds` cost at `hourMicros` an hour, in micros. */
export const timedCostMicros = (seconds: number, hourMicros: number | bigint) =>
  Math.ceil((Math.max(0, seconds) * Number(hourMicros)) / 3600);
