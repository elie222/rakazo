import type { MeetingCalendarEvent } from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { meetingUtcDayStart } from "../meeting-service.js";
import type { CalendarRule } from "./calendar-rules.js";
import { matchCalendarRule, selectedCalendarRule } from "./calendar-rules.js";

// Only displace a future default on this same calendar. A shared reservation
// could be supporting another member's explicit choice.
export async function reclaimableBooking(
  db: PrismaClient,
  connection: { id: string; spaceId: string; userId: string; rules: CalendarRule[] },
  selected: MeetingCalendarEvent,
  events: MeetingCalendarEvent[],
  bookings: Map<string, { eventId: string; startsAt: Date; sessionId: string }>,
  now: Date,
) {
  const day = meetingUtcDayStart(selected.startsAt.getTime());
  for (const event of events.toReversed()) {
    const booking = bookings.get(event.id);
    if (
      !booking ||
      booking.startsAt <= now ||
      meetingUtcDayStart(booking.startsAt.getTime()) !== day ||
      matchCalendarRule(connection.rules, event)?.scope !== "calendar"
    )
      continue;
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
    if (current?.scope === "calendar" && current.botId === session.botId) return booking;
  }
}

export async function syncScheduledTranscriptSharing(
  tx: Pick<Prisma.TransactionClient, "meetingSession" | "meetingCalendarBooking">,
  owner: { userId: string; spaceId: string },
  id: string,
) {
  // A private occurrence vetoes sharing for all duplicates booked by the same owner.
  const shareTranscript = !(await tx.meetingCalendarBooking.findFirst({
    where: {
      sessionId: id,
      connection: { userId: owner.userId, spaceId: owner.spaceId },
      shareTranscript: false,
    },
    select: { eventId: true },
  }));
  await tx.meetingSession.updateMany({
    where: {
      id,
      userId: owner.userId,
      spaceId: owner.spaceId,
      status: "scheduled",
      receivedAt: null,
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
  if (!session) return;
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
    return syncScheduledTranscriptSharing(tx, session, sessionId);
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
    await syncScheduledTranscriptSharing(tx, { ...owner, spaceId: session.spaceId }, sessionId);
  }
}
