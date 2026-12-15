import type { JobPublisher } from "@rakazo/adapter-kit";
import { phoneCallRecoverJob } from "@rakazo/adapter-kit";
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
