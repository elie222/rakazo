import type { MeetingCalendarProvider, MeetingJoinRequest } from "@rakazo/adapter-kit";
import { MeetingCalendarScheduleRejected, RetryJobLaterError } from "@rakazo/adapter-kit";
import type { HeldLease, PrismaClient } from "@rakazo/db";
import { withLease } from "@rakazo/db";

/**
 * Removes one calendar booking for a provider that reserves a participant per session.
 * Other calendars may share the session, so the participant is released only with the last
 * booking. Admission holds the same lease while it attaches a calendar to an existing session,
 * so no booking can join the session between this count and the removal.
 */
export async function releaseSessionBooking(
  prisma: PrismaClient,
  provider: MeetingCalendarProvider,
  connectionId: string,
  booking: { eventId: string; sessionId: string },
  lease: HeldLease,
  drop: () => Promise<void>,
) {
  const release = async (signal: AbortSignal) => {
    const [session, others] = await Promise.all([
      prisma.meetingSession.findFirst({
        where: { id: booking.sessionId },
        select: {
          externalId: true,
          closedAt: true,
          status: true,
          requestedAt: true,
          expiresAt: true,
        },
      }),
      prisma.meetingCalendarBooking.count({
        where: { sessionId: booking.sessionId, NOT: { connectionId, eventId: booking.eventId } },
      }),
    ]);
    const active = session && !session.closedAt && session.status !== "leaving";
    await provider.unschedule(booking.eventId, signal, {
      sessionId: booking.sessionId,
      externalId: session?.externalId ?? null,
      lastBooking: !active || others === 0,
      pendingUntil: session?.requestedAt && !session.externalId ? session.expiresAt : undefined,
    });
    await drop();
  };
  const owner = await prisma.meetingSession.findFirst({
    where: { id: booking.sessionId },
    select: { spaceId: true },
  });
  if (!owner) return release(lease.signal);
  await withLease(
    prisma,
    `meeting-admission:${owner.spaceId}`,
    { ttlMs: 15_000, signal: lease.signal },
    (admission) => release(admission.signal),
  );
}

/**
 * Reserves the participant for one booking. A provider that reserves one per session looks for
 * the session's participant before creating it, so calendars sharing the session take turns
 * under its lease: the later one finds the earlier one's participant instead of adding another.
 * A calendar that finds the lease held throws `LeaseHeldError` and syncs again later.
 */
export function scheduleBooking(
  prisma: PrismaClient,
  provider: MeetingCalendarProvider,
  event: { id: string; startsAt: Date },
  key: string,
  request: MeetingJoinRequest,
  lease: HeldLease,
) {
  const schedule = (signal: AbortSignal) =>
    provider.schedule(event.id, key, event.startsAt, request, signal);
  if (!provider.schedulesPerSession) return schedule(lease.signal);
  return withLease(
    prisma,
    `meeting-schedule:${request.sessionId}`,
    { ttlMs: 30_000, signal: lease.signal },
    async (held) => {
      // A bot deletion may have retired the session since admission.
      await prisma.meetingSession.findFirstOrThrow({
        where: { id: request.sessionId, closedAt: null, status: { not: "leaving" } },
        select: { id: true },
      });
      return provider.schedule(
        event.id,
        key,
        event.startsAt,
        request,
        held.signal,
        async (create, missingExternalId) => {
          // A missing lookup after an ambiguous POST is not proof that no bot exists.
          const where = {
            id: request.sessionId,
            closedAt: null,
            externalId: null,
            status: "scheduled",
          };
          const requestedAt = new Date();
          const claim = await prisma.meetingSession.updateMany({
            where: missingExternalId
              ? { ...where, externalId: missingExternalId }
              : { ...where, requestedAt: null },
            data: { requestedAt, externalId: null },
          });
          if (!claim.count) throw new RetryJobLaterError(30_000);
          try {
            return await create();
          } catch (error) {
            // Only a definite refusal permits a later create.
            if (
              error instanceof RetryJobLaterError ||
              error instanceof MeetingCalendarScheduleRejected
            )
              await prisma.meetingSession.updateMany({
                where: { ...where, requestedAt },
                data: { requestedAt: null },
              });
            throw error;
          }
        },
      );
    },
  );
}
