import type { Prisma, PrismaClient } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
import { runAsSystem } from "../database/row-security.js";
import { CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS } from "../database/transaction-retry.js";
import type { HeldTime } from "./timed-holds.js";
import {
  chargedOrganization,
  extendTimedHold,
  fundedSeconds,
  heldTimeLeft,
  holdNeedsNoRenewal,
  pendingTimedHoldsWhere,
  settleTimedHoldsTx,
  timedCostMicros,
} from "./timed-holds.js";

/** Meeting bots and phone calls: charged by the minute from a session row of their own. */
type SessionKind = "meeting" | "telephony";

type Client = PrismaClient | Prisma.TransactionClient;

type SessionRow = {
  spaceId: string;
  userId: string;
  botId: string;
  provider: string;
  hourlyPriceMicros: bigint | null;
  billedFrom: Date | null;
  heldUntil: Date | null;
  settledAt: Date | null;
  /** When it ended, or null while it runs. */
  endedAt: Date | null;
  /** Where its charge starts: a call only once it is answered, a bot once the provider has it. */
  chargedFrom: Date | null;
};

const SESSION_SELECT = {
  spaceId: true,
  userId: true,
  botId: true,
  provider: true,
  hourlyPriceMicros: true,
  billedFrom: true,
  heldUntil: true,
  settledAt: true,
} as const;

/** The ledger call a session's first hold is reserved under; renewals add their start. */
const sessionHoldBase = (kind: SessionKind, id: string) => `${kind}:${id}`;

async function readSession(
  client: Client,
  kind: SessionKind,
  id: string,
): Promise<SessionRow | null> {
  if (kind === "meeting") {
    const row = await client.meetingSession.findUnique({
      where: { id },
      select: { ...SESSION_SELECT, closedAt: true, externalId: true },
    });
    if (!row) return null;
    const { closedAt, externalId, ...rest } = row;
    // A bot the provider never created, such as one whose join it refused, cost nothing.
    return { ...rest, endedAt: closedAt, chargedFrom: externalId ? rest.billedFrom : null };
  }
  const row = await client.phoneCall.findUnique({
    where: { id },
    select: { ...SESSION_SELECT, endedAt: true, connectedAt: true },
  });
  if (!row) return null;
  const { connectedAt, ...rest } = row;
  const chargedFrom =
    connectedAt && rest.billedFrom
      ? new Date(Math.max(connectedAt.getTime(), rest.billedFrom.getTime()))
      : null;
  return { ...rest, chargedFrom };
}

/** Sets the session's `data` while `where` still holds; whether it did. */
async function updateSession(
  client: Client,
  kind: SessionKind,
  where: Prisma.MeetingSessionWhereInput & Prisma.PhoneCallWhereInput,
  data: { hourlyPriceMicros?: bigint; billedFrom?: Date; heldUntil?: Date; settledAt?: Date },
) {
  const result =
    kind === "meeting"
      ? await client.meetingSession.updateMany({ where, data })
      : await client.phoneCall.updateMany({ where, data });
  return result.count > 0;
}

const openWhere = (kind: SessionKind) =>
  kind === "meeting" ? { closedAt: null } : { endedAt: null };

function extendHold(
  prisma: PrismaClient,
  kind: SessionKind,
  id: string,
  row: SessionRow & { hourlyPriceMicros: bigint; billedFrom: Date; heldUntil: Date },
  organizationId: string,
  now: Date,
) {
  return extendTimedHold(
    prisma,
    {
      kind,
      base: sessionHoldBase(kind, id),
      origin: row.billedFrom,
      heldUntil: row.heldUntil,
      hourMicros: Number(row.hourlyPriceMicros),
      organizationId,
      userId: row.userId,
      spaceId: row.spaceId,
      botId: row.botId,
      provider: row.provider,
    },
    now,
    async (from, to) => {
      if (await updateSession(prisma, kind, { id, heldUntil: from }, { heldUntil: to })) return to;
      return (await readSession(prisma, kind, id))?.heldUntil ?? from;
    },
  );
}

/**
 * Whether the Space's organization can fund `minSeconds` of a session at `hourMicros` an hour for
 * this member. Always true where the session would not be charged.
 */
export async function sessionStartFunded(
  prisma: PrismaClient,
  kind: SessionKind,
  scope: { spaceId: string; userId: string },
  hourMicros: number,
  minSeconds: number,
): Promise<boolean> {
  const seconds = await sessionFundedSeconds(prisma, kind, scope, hourMicros);
  return seconds === null || seconds >= minSeconds;
}

/** How many seconds of a session the organization can fund now; null when none is charged. */
export async function sessionFundedSeconds(
  prisma: PrismaClient,
  kind: SessionKind,
  scope: { spaceId: string; userId: string },
  hourMicros: number,
): Promise<number | null> {
  if (hourMicros <= 0) return null;
  return runAsSystem(`check what an organization can fund of a ${kind} session`, async () => {
    const organizationId = await chargedOrganization(prisma, scope.spaceId);
    if (!organizationId) return null;
    return fundedSeconds(prisma, kind, organizationId, scope.userId, hourMicros);
  });
}

/**
 * Charges an open session to the credit ledger at `hourMicros` an hour from `now`: it holds as
 * much as can be funded, up to the longest hold, and its time limit is where the hold ends. Null
 * when the session is not charged there or is held already.
 */
export async function holdSession(
  prisma: PrismaClient,
  kind: SessionKind,
  id: string,
  hourMicros: number,
  now = new Date(),
): Promise<HeldTime | null> {
  if (hourMicros <= 0) return null;
  return runAsSystem(`hold a ${kind} session's time on the credit ledger`, async () => {
    const row = await readSession(prisma, kind, id);
    const organizationId = await chargedOrganization(prisma, row?.spaceId ?? null);
    if (!organizationId) return null;
    const claimed = await updateSession(
      prisma,
      kind,
      { id, hourlyPriceMicros: null, ...openWhere(kind) },
      { hourlyPriceMicros: BigInt(hourMicros), billedFrom: now, heldUntil: now },
    );
    if (!claimed) return null;
    const held = {
      ...row!,
      hourlyPriceMicros: BigInt(hourMicros),
      billedFrom: now,
      heldUntil: now,
    };
    return heldTimeLeft(await extendHold(prisma, kind, id, held, organizationId, now), now);
  });
}

/**
 * The time left on an open session, renewing its hold when it nears the end. One nothing holds
 * yet, such as one the previous release started, is charged at `hourMicros` from now on. Null
 * when the session is not charged to the ledger.
 */
export async function sessionTimeLeft(
  prisma: PrismaClient,
  kind: SessionKind,
  id: string,
  hourMicros: number,
  now = new Date(),
): Promise<HeldTime | null> {
  return runAsSystem(`renew a ${kind} session's hold on the credit ledger`, async () => {
    const row = await readSession(prisma, kind, id);
    if (!row || row.endedAt) return null;
    const { hourlyPriceMicros, billedFrom, heldUntil } = row;
    if (hourlyPriceMicros === null || !billedFrom || !heldUntil)
      return holdSession(prisma, kind, id, hourMicros, now);
    if (holdNeedsNoRenewal(heldUntil, now)) return heldTimeLeft(heldUntil, now);
    const organizationId = await chargedOrganization(prisma, row.spaceId);
    // Billing was turned off since it started: the session is no longer limited.
    if (!organizationId) return null;
    const held = { ...row, hourlyPriceMicros, billedFrom, heldUntil };
    return heldTimeLeft(await extendHold(prisma, kind, id, held, organizationId, now), now);
  });
}

/**
 * A session that ran with nothing held, such as one whose hold found no credits in a race, gets an
 * empty hold to settle, so its time is charged as unfunded overage rather than dropped.
 */
async function keepUnheldTimeCharged(
  tx: Prisma.TransactionClient,
  kind: SessionKind,
  id: string,
  row: SessionRow,
) {
  const base = sessionHoldBase(kind, id);
  const held = await tx.billingEntry.count({
    where: pendingTimedHoldsWhere(base),
  });
  if (held) return;
  const organizationId = await chargedOrganization(tx, row.spaceId);
  if (!organizationId) return;
  const account = await tx.modelCreditAccount.findUnique({
    where: { organizationId },
    select: { organizationId: true },
  });
  if (!account) return;
  const callId = `${base}:unheld`;
  await tx.billingEntry.createMany({
    data: {
      id: callId,
      callId,
      source: `call:${callId}`,
      kind,
      organizationId,
      userId: row.userId,
      spaceId: row.spaceId,
      botId: row.botId,
      provider: row.provider,
      amountMicros: 0n,
      pending: true,
      allocations: [],
      fundedMicros: 0n,
      reconciliationState: "pending",
    },
    skipDuplicates: true,
  });
}

async function settleSessionTx(tx: Prisma.TransactionClient, kind: SessionKind, id: string) {
  if (kind === "meeting") await lockRows(tx, { meeting_sessions: id });
  else await lockRows(tx, { phone_calls: id });
  const row = await readSession(tx, kind, id);
  const base = sessionHoldBase(kind, id);
  // A session settled already, gone, or never held has only stray holds left: return them.
  if (!row || row.settledAt || row.hourlyPriceMicros === null)
    return settleTimedHoldsTx(tx, base, 0);
  if (!row.endedAt) return;
  const seconds = row.chargedFrom ? (row.endedAt.getTime() - row.chargedFrom.getTime()) / 1000 : 0;
  const micros = timedCostMicros(seconds, row.hourlyPriceMicros);
  if (micros > 0) await keepUnheldTimeCharged(tx, kind, id, row);
  await settleTimedHoldsTx(tx, base, micros);
  await updateSession(tx, kind, { id, settledAt: null }, { settledAt: new Date() });
}

/**
 * Charges an ended session its exact duration at the price it was held at. A session never held,
 * still open, or settled already is left alone.
 */
export async function settleSession(prisma: PrismaClient, kind: SessionKind, id: string) {
  await runAsSystem(`settle a ${kind} session on the credit ledger`, () =>
    prisma.$transaction(
      (tx) => settleSessionTx(tx, kind, id),
      CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS,
    ),
  );
}

/**
 * Settles a session hold nothing settled: its exact duration once the session has ended, nothing
 * when it settled already or is gone. Returns when to look again while it is open. Runs as system.
 */
export async function reconcileSessionHold(
  prisma: PrismaClient,
  callId: string,
  now = new Date(),
): Promise<Date | null> {
  const [kind, id] = callId.split(":");
  if ((kind !== "meeting" && kind !== "telephony") || !id) throw new Error("Unknown session hold");
  const row = await readSession(prisma, kind, id);
  if (row && !row.endedAt && !row.settledAt)
    return new Date(Math.max(now.getTime() + 10 * 60_000, row.heldUntil?.getTime() ?? 0));
  await prisma.$transaction(
    (tx) => settleSessionTx(tx, kind, id),
    CREDIT_ACCOUNT_LOCK_TRANSACTION_OPTIONS,
  );
  return null;
}
