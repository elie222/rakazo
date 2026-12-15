import { createHash } from "node:crypto";
import type { MeetingCalendarEvent } from "@rakazo/adapter-kit";
import type { MeetingCalendarAction } from "@rakazo/core";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";

export type CalendarRule = { scope: string; targetId: string; botId: string | null };

export function matchCalendarRule<T extends CalendarRule>(
  rules: readonly T[],
  event: Pick<MeetingCalendarEvent, "id" | "seriesId">,
) {
  return (
    rules.find((rule) => rule.scope === "event" && rule.targetId === event.id) ??
    rules.find((rule) => rule.scope === "series" && rule.targetId === event.seriesId) ??
    rules.find((rule) => rule.scope === "calendar")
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
  db: Pick<Prisma.TransactionClient, "meetingCalendarRule" | "bot">,
  connection: { id: string; spaceId: string },
  event: MeetingCalendarEvent,
) {
  const rules = await db.meetingCalendarRule.findMany({
    where: {
      connectionId: connection.id,
      OR: [
        { scope: "calendar" },
        { scope: "event", targetId: event.id },
        ...(event.seriesId ? [{ scope: "series", targetId: event.seriesId }] : []),
      ],
    },
    select: { scope: true, targetId: true, botId: true, shareTranscript: true },
  });
  return matchCalendarRule(await activeCalendarRules(db, connection.spaceId, rules), event);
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

async function lockActiveBot(tx: Prisma.TransactionClient, spaceId: string, botId: string) {
  // Serialize with archive and deletion, even if the route checked access before either committed.
  const [active] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM bots WHERE id = ${botId} AND "spaceId" = ${spaceId}
        AND "archivedAt" IS NULL FOR SHARE
    `;
  if (!active) throw new ClientError("NOT_FOUND", "This bot is no longer available.");
}

export async function saveCalendarSelection(
  tx: Prisma.TransactionClient,
  spaceId: string,
  connectionId: string,
  botId: string,
  event: MeetingCalendarEvent,
  action: MeetingCalendarAction,
  shareTranscript: boolean,
) {
  await lockActiveBot(tx, spaceId, botId);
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
  }
}

// Rule bot IDs have no foreign key. Keep explicit skips even when a bot disappears.
export async function activeCalendarRules<T extends CalendarRule>(
  db: Pick<Prisma.TransactionClient, "bot">,
  spaceId: string,
  rules: T[],
) {
  const ids = new Set(rules.flatMap((rule) => (rule.botId ? [rule.botId] : [])));
  if (!ids.size) return rules;
  const bots = await db.bot.findMany({
    where: { id: { in: [...ids] }, spaceId, archivedAt: null },
    select: { id: true },
  });
  const active = new Set(bots.map((bot) => bot.id));
  return rules.filter((rule) => rule.botId === null || active.has(rule.botId));
}

export async function saveAutoJoin(
  tx: Prisma.TransactionClient,
  spaceId: string,
  connectionId: string,
  botId: string,
  enabled: boolean,
) {
  const key = { connectionId, scope: "calendar", targetId: "*" };
  const where = { connectionId_scope_targetId: key };
  if (enabled) {
    await lockActiveBot(tx, spaceId, botId);
    const current = await tx.meetingCalendarRule.findUnique({ where });
    if (
      current?.botId &&
      current.botId !== botId &&
      (await activeCalendarRules(tx, spaceId, [current])).length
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
