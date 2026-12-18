import { createHash } from "node:crypto";
import type { MeetingCalendarEvent, MeetingCalendarProvider } from "@rakazo/adapter-kit";
import type { MeetingCalendarAction } from "@rakazo/core";
import { ClientError, deadlineSignal } from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient } from "@rakazo/db";
import {
  assertLeaseHeld,
  runAsSystem,
  runAsSystemInTransaction,
  safeIsSpaceOwner,
  visibleBotWhere,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { parseMeetingUrl } from "../meeting-link.js";

// An empty digest keeps the provider cancellation retryable even after a session closes.
export const pendingRemovalDigest = "";

type Owner = { spaceId: string; userId: string };

export type CalendarRule = { scope: string; targetId: string; botId: string | null };

export function matchCalendarRule<T extends CalendarRule>(
  rules: readonly T[],
  event: Pick<MeetingCalendarEvent, "id" | "seriesId">,
) {
  const selected =
    rules.find((rule) => rule.scope === "event" && rule.targetId === event.id) ??
    rules.find((rule) => rule.scope === "series" && rule.targetId === event.seriesId) ??
    rules.find((rule) => rule.scope === "calendar");
  if (
    selected?.scope === "calendar" &&
    rules.some(
      (rule) =>
        rule.scope === "rejected" && rule.targetId === event.id && rule.botId === selected.botId,
    )
  )
    return { ...selected, botId: null };
  return selected;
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
  db: Pick<Prisma.TransactionClient, "meetingCalendarRule" | "bot" | "spaceMember">,
  connection: Owner & { id: string },
  event: MeetingCalendarEvent,
) {
  const rules = await db.meetingCalendarRule.findMany({
    where: {
      connectionId: connection.id,
      OR: [
        { scope: "calendar" },
        { scope: { in: ["event", "rejected"] }, targetId: event.id },
        ...(event.seriesId ? [{ scope: "series", targetId: event.seriesId }] : []),
      ],
    },
    select: { scope: true, targetId: true, botId: true, shareTranscript: true },
  });
  return matchCalendarRule(await activeCalendarRules(db, connection, rules), event);
}

async function visibleActiveBots(db: Pick<Prisma.TransactionClient, "spaceMember">, owner: Owner) {
  return {
    spaceId: owner.spaceId,
    archivedAt: null,
    ...visibleBotWhere(owner.userId, await safeIsSpaceOwner(db, owner)),
  };
}

async function lockActiveBot(tx: Prisma.TransactionClient, owner: Owner, botId: string) {
  // Serialize with archive and deletion, even if the route checked access before either committed.
  const [active] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM bots WHERE id = ${botId} AND "spaceId" = ${owner.spaceId}
        AND "archivedAt" IS NULL FOR SHARE
    `;
  if (
    !active ||
    !(await tx.bot.findFirst({
      where: { id: botId, ...(await visibleActiveBots(tx, owner)) },
      select: { id: true },
    }))
  )
    throw new ClientError("NOT_FOUND", "This bot is no longer available.");
}

export function calendarLink(event: MeetingCalendarEvent) {
  if (!event.meetingUrl) return null;
  try {
    return parseMeetingUrl(event.meetingUrl);
  } catch (error) {
    if (error instanceof ClientError) return null;
    throw error;
  }
}

export async function privateSeriesEvents(
  db: Prisma.TransactionClient,
  provider: MeetingCalendarProvider,
  connection: Owner & { id: string },
  botId: string,
  event: MeetingCalendarEvent,
  startsThrough: Date,
) {
  // Different calendars can use different series IDs for the same conference.
  const [oldest] = await runAsSystem(
    "bound the lookup to this bot's existing bookings",
    () =>
      db.$queryRaw<{ startsAt: Date }[]>`
      SELECT b."startsAt" FROM meeting_calendar_bookings b
      JOIN meeting_sessions s ON s.id = b."sessionId"
      WHERE s."spaceId" = ${connection.spaceId} AND s."botId" = ${botId}
        AND b."startsAt" <= ${startsThrough}
        AND ((b."connectionId" = ${connection.id} AND b."seriesId" IS NULL)
          OR (b."connectionId" <> ${connection.id} AND s."activeKey" IS NOT NULL))
      ORDER BY b."startsAt" LIMIT 1
    `,
  );
  const events = [event];
  if (oldest) {
    let incomplete = false;
    const window = {
      upcoming: new Date(oldest.startsAt.getTime() - 1),
      startsThrough,
      onIncomplete: (affected: (id: string) => boolean) => {
        if (affected(event.id)) incomplete = true;
      },
    };
    for await (const item of provider.listEvents(
      event.calendarId,
      window,
      deadlineSignal(15_000),
    )) {
      if (
        item.calendarId === event.calendarId &&
        item.seriesId === event.seriesId &&
        item.id !== event.id
      )
        events.push(item);
    }
    // A partial listing could miss a shared booking on another calendar.
    if (incomplete)
      throw new ClientError("CONFLICT", "Could not verify the full series. Try again.");
  }
  return events;
}

// Attach before background reconciliation so another booker's sync cannot restore
// sharing while the private calendar is waiting for its provider request.
async function attachPrivateBookings(
  tx: Prisma.TransactionClient,
  owner: Owner,
  connectionId: string,
  botId: string,
  events: MeetingCalendarEvent[],
) {
  const keys = new Map<string, MeetingCalendarEvent[]>();
  for (const event of events) {
    const link = calendarLink(event);
    if (!link || event.declined || event.cancelled) continue;
    const key = meetingBookingKey(owner.spaceId, botId, link.key, event.startsAt);
    const group = keys.get(key) ?? [];
    group.push(event);
    keys.set(key, group);
  }
  if (!keys.size) return;
  const sessions = await runAsSystemInTransaction(
    tx,
    "match private picks to the same bot and conference",
    async () =>
      tx.$queryRaw<{ id: string; activeKey: string }[]>`
      SELECT id, "activeKey" FROM meeting_sessions
      WHERE "spaceId" = ${owner.spaceId} AND "botId" = ${botId}
        AND "activeKey" = ANY(${[...keys.keys()]}::text[])
      ORDER BY id FOR UPDATE
    `,
  );
  const data = sessions.flatMap(({ id, activeKey }) =>
    (keys.get(activeKey) ?? []).map((event) => ({
      connectionId,
      eventId: event.id,
      seriesId: event.seriesId,
      startsAt: event.startsAt,
      sessionId: id,
      shareTranscript: false,
      configDigest: "reserved",
    })),
  );
  if (data.length) await tx.meetingCalendarBooking.createMany({ data, skipDuplicates: true });
}

export async function saveCalendarSelection(
  tx: Prisma.TransactionClient,
  owner: Owner,
  connectionId: string,
  botId: string,
  event: MeetingCalendarEvent,
  action: MeetingCalendarAction,
  shareTranscript: boolean,
  occurrences: MeetingCalendarEvent[],
) {
  await lockActiveBot(tx, owner, botId);
  const scope = action === "series" || action === "removeSeries" ? "series" : "event";
  const targetId = scope === "series" ? event.seriesId : event.id;
  if (!targetId) throw new ClientError("BAD_REQUEST", "This meeting does not repeat.");

  if (action === "removeSeries") {
    await tx.meetingCalendarRule.deleteMany({
      where: {
        connectionId,
        botId,
        OR: [
          { scope, targetId },
          { scope: "event", seriesId: targetId },
        ],
      },
    });
    // Exclude this bot's own default only. Another bot's calendar choice still applies.
    if (
      await tx.meetingCalendarRule.findFirst({
        where: { connectionId, scope: "calendar", botId },
      })
    ) {
      await tx.meetingCalendarRule.createMany({
        data: [{ connectionId, scope, targetId, botId: null }],
        skipDuplicates: true,
      });
    }
  } else {
    const selected = {
      botId: action === "skip" ? null : botId,
      shareTranscript: action !== "skip" && shareTranscript,
      eventStartsAt: scope === "event" ? event.startsAt : null,
      seriesId: scope === "event" ? event.seriesId : null,
    };
    await tx.meetingCalendarRule.upsert({
      where: { connectionId_scope_targetId: { connectionId, scope, targetId } },
      create: {
        connectionId,
        scope,
        targetId,
        ...selected,
      },
      update: selected,
    });
    // Re-enable the visible instance when a series is selected from a skipped occurrence.
    if (action === "series") {
      await tx.meetingCalendarRule.deleteMany({
        where: { connectionId, scope: "event", targetId: event.id },
      });
    }
    if (selected.botId && !selected.shareTranscript) {
      const overrides =
        action === "series"
          ? await activeCalendarRules(
              tx,
              owner,
              await tx.meetingCalendarRule.findMany({
                where: { connectionId, scope: "event" },
              }),
            )
          : [];
      const excluded = overrides.map((rule) => rule.targetId);
      await attachPrivateBookings(
        tx,
        owner,
        connectionId,
        botId,
        occurrences.filter((item) => !excluded.includes(item.id)),
      );
      const affected = {
        connectionId,
        OR: [
          { eventId: { in: occurrences.map((item) => item.id) } },
          ...(action === "series" ? [{ seriesId: targetId }] : []),
        ],
        eventId: { notIn: excluded },
      };
      const bookings = await tx.meetingCalendarBooking.findMany({
        where: affected,
        select: { sessionId: true },
      });
      if (!bookings.length) return;
      const sessions = bookings.map((booking) => booking.sessionId);
      // Another member may own a shared session. Only tighten privacy on this calendar's bookings.
      await runAsSystemInTransaction(
        tx,
        "honor private calendar picks on shared sessions",
        async () => {
          await tx.meetingSession.updateMany({
            where: {
              id: { in: sessions },
              spaceId: owner.spaceId,
              botId,
              status: { not: "ready" },
            },
            data: { shareTranscript: false },
          });
        },
      );
      await tx.meetingCalendarBooking.updateMany({
        where: { ...affected, sessionId: { in: sessions } },
        data: { shareTranscript: false },
      });
    }
  }
}

// Rule bot IDs have no foreign key. Keep explicit skips even when a bot disappears.
export async function activeCalendarRules<T extends CalendarRule>(
  db: Pick<Prisma.TransactionClient, "bot" | "spaceMember">,
  owner: Owner,
  rules: T[],
) {
  const ids = new Set(rules.flatMap((rule) => (rule.botId ? [rule.botId] : [])));
  if (!ids.size) return rules;
  const bots = await db.bot.findMany({
    where: { id: { in: [...ids] }, ...(await visibleActiveBots(db, owner)) },
    select: { id: true },
  });
  const active = new Set(bots.map((bot) => bot.id));
  return rules.filter((rule) => rule.botId === null || active.has(rule.botId));
}

export async function saveAutoJoin(
  tx: Prisma.TransactionClient,
  owner: Owner,
  connectionId: string,
  botId: string,
  enabled: boolean,
) {
  const key = { connectionId, scope: "calendar", targetId: "*" };
  const where = { connectionId_scope_targetId: key };
  if (enabled) {
    await lockActiveBot(tx, owner, botId);
    const current = await tx.meetingCalendarRule.findUnique({ where });
    if (
      current?.botId &&
      current.botId !== botId &&
      (await activeCalendarRules(tx, owner, [current])).length
    )
      throw new ClientError("CONFLICT", "Another bot already joins this calendar.");
    await tx.meetingCalendarRule.upsert({
      where,
      create: { ...key, botId, shareTranscript: true },
      update: { botId, shareTranscript: true },
    });
  } else {
    await tx.meetingCalendarRule.deleteMany({ where: { ...key, botId } });
  }
}

// Record the effect of the choice while the calendar is locked. A delayed job
// cannot infer when a member opted out from the time the job was queued.
export async function refreshWithdrawals(
  tx: Prisma.TransactionClient,
  owner: Owner,
  connectionId: string,
  now: Date,
  eventId?: string,
) {
  const bookings = await tx.meetingCalendarBooking.findMany({
    where: { connectionId, startsAt: { gt: now }, eventId },
    select: { eventId: true, seriesId: true, sessionId: true, withdrawn: true },
  });
  if (!bookings.length) return;
  const rules = await activeCalendarRules(
    tx,
    owner,
    await tx.meetingCalendarRule.findMany({ where: { connectionId } }),
  );
  const sessions = await runAsSystemInTransaction(
    tx,
    "check bots on this calendar's shared bookings",
    () =>
      tx.meetingSession.findMany({
        where: { id: { in: bookings.map((b) => b.sessionId) }, spaceId: owner.spaceId },
        select: { id: true, botId: true },
      }),
  );
  const bots = new Map(sessions.map((s) => [s.id, s.botId]));
  const changed = bookings.filter((b) => {
    const rule = matchCalendarRule(rules, { id: b.eventId, seriesId: b.seriesId });
    const botId = bots.get(b.sessionId);
    return b.withdrawn !== (rule?.botId !== botId);
  });
  for (const withdrawn of [true, false]) {
    const ids = changed.filter((b) => b.withdrawn !== withdrawn).map((b) => b.eventId);
    if (ids.length)
      await tx.meetingCalendarBooking.updateMany({
        where: { connectionId, eventId: { in: ids } },
        data: { withdrawn },
      });
  }
  const withdrawnIds = changed.filter((b) => !b.withdrawn).map((b) => b.sessionId);
  if (!withdrawnIds.length) return;
  await runAsSystemInTransaction(
    tx,
    "suppress publication when the last booking is withdrawn",
    async () => {
      await tx.$queryRaw`SELECT id FROM meeting_sessions WHERE id = ANY(${withdrawnIds}::text[]) AND "spaceId" = ${owner.spaceId} ORDER BY id FOR UPDATE`;
      const remaining = await tx.meetingCalendarBooking.findMany({
        where: {
          sessionId: { in: withdrawnIds },
          withdrawn: false,
          configDigest: { not: pendingRemovalDigest },
        },
        select: { sessionId: true },
      });
      await tx.meetingSession.updateMany({
        where: {
          spaceId: owner.spaceId,
          id: { in: withdrawnIds, notIn: remaining.map((b) => b.sessionId) },
          status: { not: "ready" },
        },
        data: { shareTranscript: false },
      });
    },
  );
}

export function recordSkippedEvent(
  tx: Prisma.TransactionClient,
  connectionId: string,
  eventId: string,
  eventStartsAt: Date,
  botId: string | null = null,
) {
  const rule = { connectionId, scope: botId ? "rejected" : "event", targetId: eventId };
  return tx.meetingCalendarRule.upsert({
    where: { connectionId_scope_targetId: rule },
    create: { ...rule, botId, eventStartsAt },
    update: { botId, eventStartsAt },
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
  return calendarLink(event);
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
        (scope === "event" || scope === "rejected") &&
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

export function isInternalMeeting(
  emails: readonly string[] | undefined,
  members: ReadonlySet<string>,
) {
  return Boolean(
    emails &&
      emails.length > 1 &&
      emails.every((email) => email.trim() && members.has(email.trim().toLowerCase())),
  );
}

export type CalendarReservation = {
  expiresAt: Date;
  internalMeeting: boolean;
  configDigest: string;
  key: string;
  linkedSessionId?: string;
};

export async function meetingInviteeMembers(
  prisma: PrismaClient,
  spaceId: string,
  events: readonly MeetingCalendarEvent[],
) {
  const invitees = new Set(
    events
      .flatMap((event) => event.participantEmails ?? [])
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
  return new Set(
    (invitees.size
      ? await prisma.member.findMany({
          where: {
            organization: { spaces: { some: { id: spaceId } } },
            user: { deactivatedAt: null, email: { in: [...invitees], mode: "insensitive" } },
          },
          select: { user: { select: { email: true } } },
        })
      : []
    ).map(({ user }) => user.email.toLowerCase()),
  );
}
