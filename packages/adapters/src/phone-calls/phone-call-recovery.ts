import type {
  JobPublisher,
  PhoneCallObservation,
  PhoneStreamTarget,
  TelephonyProvider,
} from "@rakazo/adapter-kit";
import {
  phoneCallHangupJob,
  phoneCallHangupJobKey,
  phoneCallRecoverJob,
} from "@rakazo/adapter-kit";
import type { PhoneCallEndReason } from "@rakazo/contracts";
import { errorStatus, isRetryableError, retry } from "@rakazo/core";
import type { HeldLease, PrismaClient } from "@rakazo/db";
import { LeaseHeldError, runAsSystem, withLease } from "@rakazo/db";
import { hashToken } from "./phone-call-identity.js";

export const ENDED_BY: Record<
  Exclude<PhoneCallObservation["status"], "ringing" | "answered">,
  PhoneCallEndReason
> = {
  completed: "completed",
  busy: "busy",
  no_answer: "no_answer",
  failed: "failed",
  canceled: "failed",
};

/** Call statuses while the user's own phone rings and while they talk: the call agent is off. */
export const TAKEN_OVER = ["ringing_user", "with_user"];

/** How long a holder's lease outlives its last renewal; the recover job waits a little longer. */
export const PHONE_CALL_LEASE_MS = 30_000;
// Terminal callbacks and redirects can precede the last frames on the media socket.
export const PHONE_MEDIA_TAIL_MS = 500;
export const PHONE_CALL_RECOVERY_MS = PHONE_CALL_LEASE_MS + 15_000;
/** After this many streams in a row that no process took up, nobody is left to carry the call. */
export const PHONE_CALL_MAX_UNOPENED = 2;
export function phoneCallRecoverAt(now = Date.now()): Date {
  return new Date(now + PHONE_CALL_RECOVERY_MS);
}

export function phoneCallLeaseKey(callId: string): string {
  return `phone-call:${callId}`;
}

export async function mediaPending(
  prisma: Pick<PrismaClient, "$queryRaw">,
  callId: string,
  ownFence = 0,
): Promise<boolean> {
  const rows = await runAsSystem(
    "look for a phone call's media",
    () => prisma.$queryRaw<unknown[]>`
    SELECT 1 FROM "leases" WHERE "key" = ${phoneCallLeaseKey(callId)} AND "fence" <> ${ownFence} AND "expiresAt" > clock_timestamp()
    UNION ALL SELECT 1 FROM phone_calls WHERE id = ${callId} AND "handoverUntil" > (clock_timestamp() AT TIME ZONE 'UTC')`,
  );
  return rows.length > 0;
}

// The provider lookup can outlast a new bridge or even a complete handover.
export async function recoverPhoneMedia(
  deps: { prisma: PrismaClient; jobs: JobPublisher },
  callId: string,
  redirect: (lease: HeldLease) => Promise<unknown>,
) {
  try {
    await withLease(
      deps.prisma,
      phoneCallLeaseKey(callId),
      { ttlMs: PHONE_CALL_LEASE_MS },
      async (lease) => {
        if (await mediaPending(deps.prisma, callId, lease.fence)) {
          await renewPhoneCallRecovery(deps, callId);
          return;
        }
        await redirect(lease);
      },
    );
  } catch (error) {
    if (!(error instanceof LeaseHeldError)) throw error;
    await renewPhoneCallRecovery(deps, callId);
  }
}

/**
 * Serialize renewal with the hangup and takeover transactions that cancel the recovery job. During
 * a takeover its own job watches the call.
 */
export function renewPhoneCallRecovery(
  { prisma, jobs }: { prisma: PrismaClient; jobs: JobPublisher },
  callId: string,
  unopened = 0,
): Promise<boolean> {
  return runAsSystem("renew phone call recovery", () =>
    prisma.$transaction(async (tx) => {
      const [call] = await tx.$queryRaw<{ active: boolean }[]>`
        SELECT (status <> ALL(${["ended", ...TAKEN_OVER]}) AND "endReason" IS NULL AND NOT "userHangupPending") AS active
        FROM phone_calls WHERE id = ${callId} FOR UPDATE`;
      if (call?.active)
        await jobs.enqueueIn(tx, phoneCallRecoverJob(callId, phoneCallRecoverAt(), unopened));
      return !!call;
    }),
  );
}

/** Unplaced recovery can settle the card before the provider returns its call ID. */
export function publishPhoneCallId(
  { prisma, jobs }: { prisma: PrismaClient; jobs: JobPublisher },
  callId: string,
  externalId: string,
) {
  return runAsSystem("record the provider's call id", () =>
    prisma.$transaction(async (tx) => {
      const [published] = await tx.phoneCall.updateManyAndReturn({
        where: { id: callId, externalId: null },
        data: { externalId },
        select: { status: true, userHangupPending: true, endReason: true },
      });
      if (!published) {
        const call = await tx.phoneCall.findUnique({
          where: { id: callId },
          select: { status: true },
        });
        return call && { status: call.status, hangUp: false, lateHangup: false };
      }
      const hangUp = published.userHangupPending || published.endReason === "ended_by_user";
      const lateHangup = published.status === "ended" && hangUp;
      if (lateHangup) {
        await tx.phoneCall.update({ where: { id: callId }, data: { userHangupPending: true } });
        await jobs.enqueueIn(tx, phoneCallHangupJob(callId, new Date(Date.now() + 25_000)));
      }
      return { status: published.status, hangUp, lateHangup };
    }),
  );
}

export async function settleLateHangup(
  {
    prisma,
    jobs,
    telephony,
  }: { prisma: PrismaClient; jobs: JobPublisher; telephony: TelephonyProvider },
  callId: string,
  externalId: string,
) {
  await hangUpProviderCall(telephony, externalId);
  await runAsSystem("settle a late phone hangup", () =>
    prisma.$transaction(async (tx) => {
      await tx.phoneCall.updateMany({
        where: { id: callId, userHangupPending: true },
        data: { userHangupPending: false },
      });
      await jobs.cancelIn(tx, phoneCallHangupJobKey(callId));
    }),
  );
}

// The API may start before workers that recognize the durable hangup job.
export async function hangUpProviderCall(telephony: TelephonyProvider, externalId: string) {
  // Reserve time for a second attempt even if the first one times out.
  await retry(() => telephony.hangUp(externalId, AbortSignal.timeout(7_000)), {
    attempts: 2,
    delayMs: 250,
    retryable: () => true,
  });
}

/** Points the call at `stream`, asking again when the provider turned the request down. */
export async function redirectProviderCall(
  { prisma, telephony }: { prisma: PrismaClient; telephony: TelephonyProvider },
  externalId: string,
  stream: PhoneStreamTarget,
  signal: AbortSignal,
) {
  const { callId, token = "" } = stream.parameters;
  const awaited = () =>
    runAsSystem("check that a call still waits for its stream", () =>
      prisma.phoneCall.count({ where: { id: callId, streamTokenHash: hashToken(token) } }),
    );
  let asked = false;
  const ask = async () => {
    // A ring that started since the first request must not be cut off by the second.
    if (asked && !(await awaited())) return;
    asked = true;
    await telephony.redirectCall(externalId, stream, signal);
  };
  await retry(ask, {
    attempts: 2,
    delayMs: 500,
    // Without an answer the stream may be opening already.
    retryable: (error) => errorStatus(error) !== undefined && isRetryableError(error),
    signal,
  });
}
