import { sliceWellFormed } from "@rakazo/core";
import type { Message, Prisma, PrismaClient } from "@rakazo/db";
import { mayBeChannelMessage } from "@rakazo/db";
import {
  meetingAttendeesForModel,
  meetingTranscriptText,
  readMeetingAttendance,
  readMeetingTurns,
} from "./meeting-transcript.js";

/** `memberUserId`: a private chat reads only the meetings its own member sent the bot to. */
export type MeetingChat = { spaceId: string; botId: string; memberUserId?: string };
type EarlierMeetingCursor = { ended_at: string; meeting_id: string };
const meetingOrder = [
  { closedAt: "desc" },
  { id: "desc" },
] satisfies Prisma.MeetingSessionOrderByWithRelationInput[];
const meetingSummary = {
  id: true,
  platform: true,
  closedAt: true,
  status: true,
} satisfies Prisma.MeetingSessionSelect;
type MeetingChatThread = {
  id: string;
  botId: string | null;
  groupId: string | null;
  externalConversationId: string | null;
  memberBotId?: string | null;
  memberUserId?: string | null;
};

/** The meetings a run may read: its bot's shared chat or a member's private one, and nowhere else. */
export function meetingChatOf(
  run: { spaceId: string; botId: string; userId: string; trigger: string },
  thread: MeetingChatThread,
  source: Pick<Message, "id" | "role" | "threadId" | "blocks"> | null,
): MeetingChat | undefined {
  const { spaceId, botId, userId } = run;
  const ownPrivateChat = thread.memberBotId === botId && thread.memberUserId === userId;
  const readable =
    (thread.botId === botId || ownPrivateChat) &&
    !thread.groupId &&
    !thread.externalConversationId &&
    (run.trigger === "user" ||
      (run.trigger === "follow_up" &&
        source?.role === "user" &&
        source.threadId === thread.id &&
        !mayBeChannelMessage(source)));
  if (!readable) return;
  return { spaceId, botId, ...(ownPrivateChat && { memberUserId: userId }) };
}

function completedMeetings(chat: MeetingChat): Prisma.MeetingSessionWhereInput {
  return {
    spaceId: chat.spaceId,
    botId: chat.botId,
    ...(chat.memberUserId && { userId: chat.memberUserId }),
    shareTranscript: true,
    closedAt: { not: null },
    status: { in: ["processing", "ready"] },
  };
}

export async function recentChatMeetings(
  prisma: Pick<PrismaClient, "meetingSession"> & {
    artifact?: Pick<PrismaClient["artifact"], "findMany">;
  },
  chat: MeetingChat,
) {
  const latest = await prisma.meetingSession.findMany({
    where: completedMeetings(chat),
    select: meetingSummary,
    orderBy: meetingOrder,
    take: 5,
  });
  let rows = latest;
  if (latest.length >= 5 && !latest.some(({ status }) => status === "ready")) {
    const olderReady = await prisma.meetingSession.findFirst({
      where: {
        ...completedMeetings(chat),
        status: "ready",
        id: { notIn: latest.map(({ id }) => id) },
      },
      select: meetingSummary,
      orderBy: meetingOrder,
    });
    if (olderReady) rows = [...latest, olderReady];
  }
  const sessionIds = rows.map((row) => row.id);
  const artifactsBySession =
    sessionIds.length > 0 && prisma.artifact
      ? new Map(
          (
            await prisma.artifact.findMany({
              where: { meetingSessionId: { in: sessionIds } },
              select: { meetingSessionId: true, name: true },
            })
          )
            .filter((row): row is { meetingSessionId: string; name: string } =>
              Boolean(row.meetingSessionId),
            )
            .map((row) => [row.meetingSessionId, { name: row.name }]),
        )
      : undefined;
  return rows.map((row) => ({
    ...row,
    sharedArtifact: artifactsBySession?.get(row.id) ?? null,
  }));
}

export async function listChatTranscripts(
  prisma: Pick<PrismaClient, "meetingSession">,
  chat: MeetingChat,
  before?: EarlierMeetingCursor,
) {
  const endedAt = before && new Date(before.ended_at);
  const records = await prisma.meetingSession.findMany({
    where: {
      ...completedMeetings(chat),
      status: "ready",
      ...(before &&
        endedAt && {
          OR: [{ closedAt: { lt: endedAt } }, { closedAt: endedAt, id: { lt: before.meeting_id } }],
        }),
    },
    select: { id: true, platform: true, closedAt: true },
    orderBy: meetingOrder,
    take: 11,
  });
  const meetings = records.slice(0, 10).map(({ id, platform, closedAt }) => ({
    meeting_id: id,
    platform,
    ended_at: closedAt!.toISOString(),
  }));
  const last = meetings.at(-1);
  return {
    meetings,
    next_before:
      records.length > meetings.length && last
        ? { ended_at: last.ended_at, meeting_id: last.meeting_id }
        : null,
  };
}

export async function readChatMeeting(
  prisma: Pick<PrismaClient, "meetingSession">,
  chat: MeetingChat,
  id: string,
  offset: number,
) {
  const meeting = await prisma.meetingSession.findFirst({
    where: { ...completedMeetings(chat), id, status: "ready" },
    select: { id: true, transcript: true, attendees: true },
  });
  if (meeting?.transcript == null) return null;
  const transcript = meetingTranscriptText(readMeetingTurns(meeting.id, meeting.transcript));
  const chunk = sliceWellFormed(transcript.slice(offset), 8_000);
  const end = offset + chunk.length;
  // Only the first page, so reading on does not repeat the list.
  const attendance = offset === 0 ? readMeetingAttendance(meeting.id, meeting.attendees) : null;
  return {
    transcript: chunk,
    next_offset: end < transcript.length ? end : null,
    ...(attendance && meetingAttendeesForModel(attendance)),
  };
}
