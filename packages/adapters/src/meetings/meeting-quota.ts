import { DAY_MS } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { runAsSystemInTransaction } from "@rakazo/db";

export const MEETING_DAILY_LIMIT = 20;

type MeetingQuotaReader = Pick<Prisma.TransactionClient, "meetingSession" | "meetingAllowanceUse">;

export function meetingUtcDayStart(timestamp: number) {
  return Math.floor(timestamp / DAY_MS) * DAY_MS;
}

/** Count paid usage and outstanding reservations together on the same UTC day. */
export function countSpaceMeetingsForDay(prisma: MeetingQuotaReader, spaceId: string, date: Date) {
  const start = meetingUtcDayStart(date.getTime());
  return countSpaceMeetings(prisma, spaceId, {
    gte: new Date(start),
    lt: new Date(start + DAY_MS),
  });
}

/** Manual admission also limits recent usage across UTC midnight. */
export function countSpaceMeetingsInPastDay(
  prisma: MeetingQuotaReader,
  spaceId: string,
  now: Date,
) {
  return countSpaceMeetings(prisma, spaceId, {
    gt: new Date(now.getTime() - DAY_MS),
    lte: now,
  });
}

type MeetingTime = { gte: Date; lt: Date } | { gt: Date; lte: Date } | { gte: Date; lte: Date };

function countedMeetings(time: MeetingTime) {
  return [
    { scheduledFor: null, createdAt: time },
    {
      scheduledFor: time,
      OR: [{ status: { not: "ended" } }, { receivedAt: { not: null } }],
    },
  ] satisfies Prisma.MeetingSessionWhereInput[];
}

async function countSpaceMeetings(prisma: MeetingQuotaReader, spaceId: string, time: MeetingTime) {
  const sessions = await prisma.meetingSession.count({
    where: { spaceId, OR: countedMeetings(time) },
  });
  const deletedBotUses = await prisma.meetingAllowanceUse.count({
    where: { spaceId, countedAt: time },
  });
  return sessions + deletedBotUses;
}

/**
 * Deleting a bot deletes its meetings, so the ones the allowance still counts are kept as uses.
 * Its upcoming reservations are not, unless the meeting already started early.
 */
export async function keepDeletedBotMeetingsCounted(
  tx: Prisma.TransactionClient,
  bot: { spaceId: string; id: string },
  now = new Date(),
) {
  // Both counters look back at most to the start of the previous UTC day.
  const since = new Date(meetingUtcDayStart(now.getTime()) - DAY_MS);
  await runAsSystemInTransaction(tx, "keep deleted bot meetings counted", async () => {
    const used = await tx.meetingSession.findMany({
      where: {
        botId: bot.id,
        spaceId: bot.spaceId,
        OR: [
          ...countedMeetings({ gte: since, lte: now }),
          { scheduledFor: { gt: now }, receivedAt: { not: null } },
        ],
      },
      select: { createdAt: true, scheduledFor: true },
    });
    await tx.meetingAllowanceUse.deleteMany({
      where: { spaceId: bot.spaceId, countedAt: { lt: since } },
    });
    if (used.length === 0) return;
    await tx.meetingAllowanceUse.createMany({
      data: used.map((row) => ({
        spaceId: bot.spaceId,
        countedAt: row.scheduledFor ?? row.createdAt,
      })),
    });
  });
}
