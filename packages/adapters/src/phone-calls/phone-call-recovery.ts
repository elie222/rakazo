import type { JobPublisher, TelephonyProvider } from "@rakazo/adapter-kit";
import {
  phoneCallHangupJob,
  phoneCallHangupJobKey,
  phoneCallRecoverJob,
} from "@rakazo/adapter-kit";
import { retry } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";

/** How long a holder's lease outlives its last renewal; the recover job waits a little longer. */
export const PHONE_CALL_LEASE_MS = 30_000;
const RECOVER_MARGIN_MS = 15_000;
export function phoneCallRecoverAt(now = Date.now()): Date {
  return new Date(now + PHONE_CALL_LEASE_MS + RECOVER_MARGIN_MS);
}

/** Serialize renewal with the hangup transaction that cancels the recovery job. */
export function renewPhoneCallRecovery(
  { prisma, jobs }: { prisma: PrismaClient; jobs: JobPublisher },
  callId: string,
): Promise<boolean> {
  return runAsSystem("renew phone call recovery", () =>
    prisma.$transaction(async (tx) => {
      const [call] = await tx.$queryRaw<{ active: boolean }[]>`
        SELECT (status <> 'ended' AND "endReason" IS NULL AND NOT "userHangupPending") AS active
        FROM phone_calls WHERE id = ${callId} FOR UPDATE`;
      if (call?.active) await jobs.enqueueIn(tx, phoneCallRecoverJob(callId, phoneCallRecoverAt()));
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
  const signal = AbortSignal.timeout(15_000);
  await retry(() => telephony.hangUp(externalId, signal), {
    attempts: 2,
    delayMs: 250,
    signal,
    retryable: () => true,
  });
}
