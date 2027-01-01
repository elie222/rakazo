import { RetryJobLaterError } from "@rakazo/adapter-kit";
import type { HeldLease } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import { signCalendarConnectionRef } from "./calendar-authorization.js";
import type { MeetingCalendarOptions } from "./calendar-service.js";

export const CONNECT_RECOVERY_MS = 10 * 60_000;
export const CONNECT_RETRY_MS = 30_000;

/** Finds the provider calendar a connection whose authorization reply was lost belongs to. */
export async function recoverCalendarConnection(
  { provider, prisma, oauthStateKey, publish }: MeetingCalendarOptions,
  connection: { id: string; spaceId: string; userId: string; createdAt: Date },
  lease: HeldLease,
  now: Date,
) {
  const remote = await provider.findConnection(
    signCalendarConnectionRef(oauthStateKey, connection.id),
    new Date(connection.createdAt.getTime() - CONNECT_RETRY_MS),
    lease.signal,
  );
  if (remote) {
    await prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.meetingCalendarConnection.update({
        where: { id: connection.id },
        data: { externalCalendarId: remote.calendarId },
      });
    });
    return remote;
  }
  if (now.getTime() - connection.createdAt.getTime() < CONNECT_RECOVERY_MS) {
    throw new RetryJobLaterError(CONNECT_RETRY_MS);
  }

  // A definite negative lookup after the recovery window lets the user start
  // a new authorization. A late provider webhook still cleans up this attempt.
  await prisma.$transaction(async (tx) => {
    await assertLeaseHeld(tx, lease);
    await tx.meetingCalendarConnection.deleteMany({
      where: { id: connection.id, externalCalendarId: null },
    });
  });
  await publish(connection);
  return null;
}
