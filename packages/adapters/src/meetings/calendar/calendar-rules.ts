import { createHash } from "node:crypto";
import type { MeetingCalendarEvent, MeetingCalendarProvider } from "@rakazo/adapter-kit";
import { ClientError, deadlineSignal } from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { parseMeetingUrl } from "../meeting-link.js";

export type CalendarRule = { scope: string; targetId: string; botId: string | null };

export function matchCalendarRule<T extends CalendarRule>(
  rules: readonly T[],
  event: Pick<MeetingCalendarEvent, "id" | "seriesId">,
) {
  return (
    rules.find((rule) => rule.scope === "event" && rule.targetId === event.id) ??
    rules.find((rule) => rule.scope === "series" && rule.targetId === event.seriesId)
  );
}

export function meetingBookingKey(
  spaceId: string,
  botId: string,
  meetingKey: string,
  startsAt: Date,
) {
  const digest = createHash("sha256")
    .update(JSON.stringify([spaceId, botId, meetingKey, startsAt.toISOString()]))
    .digest("hex");
  return `calendar:${digest}`;
}

export async function selectedCalendarRule(
  db: Pick<Prisma.TransactionClient, "meetingCalendarRule">,
  connectionId: string,
  event: MeetingCalendarEvent,
) {
  const rules = await db.meetingCalendarRule.findMany({
    where: {
      connectionId,
      OR: [
        { scope: "event", targetId: event.id },
        ...(event.seriesId ? [{ scope: "series", targetId: event.seriesId }] : []),
      ],
    },
    select: { scope: true, targetId: true, botId: true, shareTranscript: true },
  });
  return matchCalendarRule(rules, event);
}

export async function syncScheduledTranscriptSharing(
  tx: Pick<Prisma.TransactionClient, "meetingSession">,
  owner: { userId: string; spaceId: string },
  id: string,
  shareTranscript: boolean,
) {
  // The session owner's choice governs the recording. Other bookings keep their own choice for a transfer.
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

/** The supported meeting link of an event that can still be scheduled in the window. */
export function eligibleCalendarLink(
  event: MeetingCalendarEvent,
  { upcoming, startsThrough }: { upcoming: Date; startsThrough: Date },
) {
  if (
    event.cancelled ||
    event.declined ||
    event.startsAt <= upcoming ||
    event.startsAt > startsThrough ||
    event.endsAt <= event.startsAt ||
    !event.meetingUrl
  )
    return null;
  try {
    return parseMeetingUrl(event.meetingUrl);
  } catch (error) {
    if (error instanceof ClientError) return null;
    throw error;
  }
}

const OCCURRENCE_RULE_RETENTION_MS = 7 * 24 * 60 * 60_000;

export async function pruneOccurrenceRules(
  { prisma, provider }: { prisma: PrismaClient; provider: MeetingCalendarProvider },
  now: Date,
  connectionId: string,
  calendarId: string,
  rules: { scope: string; targetId: string; eventStartsAt: Date | null }[],
  lease: HeldLease,
) {
  const cutoff = new Date(now.getTime() - OCCURRENCE_RULE_RETENTION_MS);
  const stale = rules
    .filter(
      ({ scope, eventStartsAt, targetId }) =>
        scope === "event" &&
        (!eventStartsAt || eventStartsAt < cutoff) &&
        provider.canConfirmAbsence?.(targetId) !== false,
    )
    .slice(0, 10);
  for (const { scope, targetId, eventStartsAt } of stale) {
    lease.signal.throwIfAborted();
    const event = await bestEffort(
      "check an old meeting calendar occurrence",
      provider.getEvent(targetId, deadlineSignal(5_000, lease.signal)),
    );
    if (event === undefined) continue;
    const where = { connectionId, scope, targetId, eventStartsAt };
    await prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      if (
        event &&
        event.calendarId === calendarId &&
        !event.cancelled &&
        event.startsAt >= cutoff
      ) {
        await tx.meetingCalendarRule.updateMany({
          where,
          data: { eventStartsAt: event.startsAt },
        });
      } else {
        await tx.meetingCalendarRule.deleteMany({ where });
      }
    });
  }
}
