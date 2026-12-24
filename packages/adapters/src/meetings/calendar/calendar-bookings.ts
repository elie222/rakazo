import type { MeetingCalendarEvent, MeetingCalendarProvider } from "@rakazo/adapter-kit";
import type { HeldLease, Prisma, PrismaClient } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import { meetingUtcDayStart } from "../meeting-service.js";
import { releaseSessionBooking } from "./calendar-release.js";
import type { CalendarRule } from "./calendar-rules.js";
import {
  calendarLink,
  isInternalMeeting,
  matchCalendarRule,
  meetingBookingKey,
  pendingRemovalDigest,
  selectedCalendarRule,
} from "./calendar-rules.js";
import type { MeetingCalendarOptions } from "./calendar-service.js";

export type Booking = { eventId: string; sessionId: string; startsAt: Date };
export type AdmissionCandidates = {
  events: MeetingCalendarEvent[];
  bookings: Map<string, Booking>;
  rules: CalendarRule[];
};

// Recheck ownership under the admission and calendar locks before replacing a default.
export async function displaceAutomaticBooking(
  db: Prisma.TransactionClient,
  connection: { id: string; spaceId: string; userId: string },
  selected: MeetingCalendarEvent,
  { events, bookings, rules }: AdmissionCandidates,
  now: Date,
) {
  const day = meetingUtcDayStart(selected.startsAt.getTime());
  for (const event of events.toReversed()) {
    const booking = bookings.get(event.id);
    if (
      !booking ||
      booking.startsAt <= now ||
      meetingUtcDayStart(booking.startsAt.getTime()) !== day ||
      matchCalendarRule(rules, event)?.scope !== "calendar"
    )
      continue;
    await db.$queryRaw`SELECT id FROM meeting_sessions WHERE id = ${booking.sessionId} FOR UPDATE`;
    const session = await db.meetingSession.findFirst({
      where: { id: booking.sessionId, status: "scheduled", receivedAt: null, closedAt: null },
      select: { botId: true },
    });
    if (
      !session ||
      (await db.meetingCalendarBooking.count({ where: { sessionId: booking.sessionId } })) !== 1
    )
      continue;
    const current = await selectedCalendarRule(db, connection, event);
    if (current?.scope !== "calendar" || current.botId !== session.botId) continue;
    await db.meetingSession.update({
      where: { id: booking.sessionId },
      data: { shareTranscript: false, activeKey: null },
    });
    await db.meetingCalendarBooking.update({
      where: { connectionId_eventId: { connectionId: connection.id, eventId: booking.eventId } },
      data: { linked: false, shareTranscript: false, configDigest: pendingRemovalDigest },
    });
    return booking;
  }
}

export async function syncScheduledTranscriptSharing(
  tx: Pick<Prisma.TransactionClient, "meetingSession" | "meetingCalendarBooking">,
  id: string,
) {
  // A private occurrence vetoes sharing across all calendars attached to this session.
  const bookings = await tx.meetingCalendarBooking.findMany({
    where: { sessionId: id },
    select: { withdrawn: true, shareTranscript: true, configDigest: true },
  });
  const shareTranscript =
    bookings.some((b) => !b.withdrawn && b.configDigest !== pendingRemovalDigest) &&
    bookings.every((b) => b.shareTranscript);
  await tx.meetingSession.updateMany({
    where: {
      id,
      closedAt: null,
      ...(shareTranscript && { status: "scheduled", receivedAt: null }),
      shareTranscript: !shareTranscript,
    },
    data: { shareTranscript },
  });
}

export async function reconcileBookingOwner(
  tx: Prisma.TransactionClient,
  sessionId: string,
  now: Date,
) {
  await tx.$queryRaw`SELECT id FROM meeting_sessions WHERE id = ${sessionId} FOR UPDATE`;
  const session = await tx.meetingSession.findFirst({
    where: { id: sessionId, status: "scheduled", receivedAt: null },
    select: { userId: true, spaceId: true },
  });
  if (!session) return syncScheduledTranscriptSharing(tx, sessionId);
  const remaining = await tx.meetingCalendarBooking.findMany({
    where: { sessionId },
    orderBy: [{ connectionId: "asc" }, { eventId: "asc" }],
    select: {
      linked: true,
      connection: { select: { userId: true, spaceId: true, disconnecting: true } },
    },
  });
  if (!remaining.length) {
    await tx.meetingSession.update({
      where: { id: sessionId },
      data: { status: "ended", activeKey: null, closedAt: now },
    });
    return;
  }

  // Transfer only before any provider observation or captured content, and only
  // to an active member who already booked this same provider bot.
  const bookers = remaining
    .filter(
      ({ linked, connection }) =>
        linked && !connection.disconnecting && connection.spaceId === session.spaceId,
    )
    .map(({ connection }) => ({ userId: connection.userId }));
  if (bookers.some(({ userId }) => userId === session.userId))
    return syncScheduledTranscriptSharing(tx, sessionId);
  const members = await tx.spaceMember.findMany({
    where: {
      spaceId: session.spaceId,
      userId: { in: bookers.map(({ userId }) => userId) },
      member: { user: { deactivatedAt: null } },
    },
    select: { userId: true },
  });
  const active = new Set(members.map(({ userId }) => userId));
  const owner = bookers.find(({ userId }) => active.has(userId));
  if (owner) {
    await tx.meetingSession.update({ where: { id: sessionId }, data: owner });
    await syncScheduledTranscriptSharing(tx, sessionId);
  }
}

export async function reconcileStartedBooking(
  db: PrismaClient,
  provider: MeetingCalendarProvider,
  connection: { id: string; spaceId: string; userId: string },
  calendarId: string,
  booking: Booking & { internalMeeting: boolean },
  members: ReadonlySet<string>,
  lease: HeldLease,
) {
  const session = await db.meetingSession.findFirst({
    where: { id: booking.sessionId, OR: [{ closedAt: null }, { status: "processing" }] },
    select: { botId: true, status: true, activeKey: true },
  });
  if (!session) return false;
  const pending = ["scheduled", "joining", "waiting"].includes(session.status);
  const where = {
    connectionId: connection.id,
    eventId: booking.eventId,
    sessionId: booking.sessionId,
  };
  const checkSelection =
    pending ||
    Boolean(
      await db.meetingCalendarBooking.findFirst({
        where: { ...where, withdrawn: true },
        select: { eventId: true },
      }),
    );
  if (!checkSelection && session.status !== "joined") return false;

  const event = await provider.getEvent(booking.eventId, lease.signal);
  const link =
    event &&
    event.calendarId === calendarId &&
    !event.cancelled &&
    !event.declined &&
    calendarLink(event);
  const sameCall =
    event &&
    link &&
    session.activeKey ===
      meetingBookingKey(connection.spaceId, session.botId, link.key, event.startsAt);
  const internalMeeting = Boolean(sameCall && isInternalMeeting(event.participantEmails, members));
  if (booking.internalMeeting !== internalMeeting) {
    await db.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.meetingCalendarBooking.updateMany({ where, data: { internalMeeting } });
    });
  }
  // A live call keeps taking notes even if its invitation changes.
  if (!checkSelection) return false;
  if (!event || !link || (pending && !sameCall)) return true;
  const rule = await selectedCalendarRule(db, connection, event);
  return !rule?.botId || rule.botId !== session.botId;
}

export async function removeCalendarBooking(
  { provider, prisma, meetings, now = () => new Date() }: MeetingCalendarOptions,
  connectionId: string,
  booking: Booking,
  lease: HeldLease,
) {
  if (provider.schedulesPerSession) {
    await releaseSessionBooking(prisma, provider, connectionId, booking, lease, async () => {
      await prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        await tx.meetingCalendarBooking.deleteMany({
          where: { connectionId, eventId: booking.eventId, sessionId: booking.sessionId },
        });
        await reconcileBookingOwner(tx, booking.sessionId, now());
      });
    });
    return null;
  }
  const failure = await provider.unschedule(booking.eventId, lease.signal).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  const leave = await prisma.$transaction(async (tx) => {
    await assertLeaseHeld(tx, lease);
    const { sessionId, eventId } = booking;
    await tx.$queryRaw`SELECT id FROM meeting_sessions WHERE id = ${sessionId} FOR UPDATE`;
    const where = { connectionId, eventId, sessionId };
    if (failure)
      await tx.meetingCalendarBooking.updateMany({
        where,
        data: { linked: false, configDigest: pendingRemovalDigest },
      });
    else await tx.meetingCalendarBooking.deleteMany({ where });

    // A retry marker is not a request to keep the bot in the call.
    const remaining = await tx.meetingCalendarBooking.findMany({
      where: { sessionId },
      select: { configDigest: true },
    });
    if (
      meetings &&
      (remaining.length || booking.startsAt <= now()) &&
      remaining.every((row) => row.configDigest === pendingRemovalDigest)
    ) {
      await tx.meetingSession.updateMany({
        where: { id: sessionId, status: { not: "ready" } },
        data: { shareTranscript: false },
      });
      return meetings.prepareLeave(tx, sessionId);
    }
    await reconcileBookingOwner(tx, sessionId, now());
  });
  await leave?.();
  return failure;
}
