import { canLeaveMeeting } from "@rakazo/contracts";
import { meetingPlatformNames, transcriptTime } from "@rakazo/core/meeting-display";
import { meetingStatusMessages } from "@rakazo/i18n/meeting-status";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

// Join and leave may wait for the service's 25-second provider deadline.
const MEETING_ACTION_TIMEOUT = 30_000;

export const meetingSources: Pick<
  Sources,
  | "meetingsAvailability"
  | "botMeetings"
  | "joinBotMeeting"
  | "leaveBotMeeting"
  | "meetingTranscript"
  | "shareMeetingTranscript"
  | "deleteMeetingTranscript"
> = {
  meetingsAvailability: async ([spaceId], store) => ({
    visible:
      spaceId !== "" && (await rpc(store, "me", {}, { space: spaceId })).meetingsEnabled === true,
  }),
  botMeetings: async ([botId], store) => {
    const list = await rpc(store, "meetings/list", { botId });
    // The visible date and time identify a meeting to the minute. Number rows
    // that still share a platform and time, without using their internal IDs.
    const timeKey = (meeting: (typeof list.meetings)[number]) =>
      `${meeting.platform}:${Math.floor(meeting.createdAt / 60_000)}`;
    const counts = new Map<string, number>();
    const meetingNumbers = new Map<string, number>();
    // Add newer meetings after existing ones in the same minute, even though
    // the list itself shows the newest first.
    const chronological = list.meetings.toSorted(
      (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
    );
    for (const meeting of chronological) {
      const key = timeKey(meeting);
      const number = (counts.get(key) ?? 0) + 1;
      counts.set(key, number);
      meetingNumbers.set(meeting.id, number);
    }
    return {
      loaded: true,
      enabled: list.enabled,
      meetings: list.meetings.map((meeting) => {
        const key = timeKey(meeting);
        return {
          id: meeting.id,
          createdAt: meeting.createdAt,
          transcriptAvailable: meeting.transcriptAvailable,
          platform: meetingPlatformNames[meeting.platform],
          statusLabel: meetingStatusMessages[meeting.status]?.message ?? "",
          number: counts.get(key) === 1 ? 0 : (meetingNumbers.get(meeting.id) ?? 0),
          canLeave: canLeaveMeeting(meeting.status),
          error: meeting.error ?? "",
        };
      }),
    };
  },
  joinBotMeeting: ([botId, url, shareTranscript], store) =>
    reply(() =>
      rpc(
        store,
        "meetings/join",
        { botId, url, shareTranscript },
        { timeout: MEETING_ACTION_TIMEOUT },
      ),
    ),
  leaveBotMeeting: ([id], store) =>
    reply(() => rpc(store, "meetings/leave", { id }, { timeout: MEETING_ACTION_TIMEOUT })),
  meetingTranscript: async ([id], store) => {
    const transcript = await rpc(store, "meetings/transcript", { id });
    return {
      loaded: true,
      canShare: transcript.artifactAvailable === false,
      turns: transcript.turns.map(({ speaker, startMs, text }, index) => ({
        id: `${startMs}:${index}`,
        speaker,
        offset: transcriptTime(startMs),
        text,
      })),
    };
  },
  shareMeetingTranscript: ([id], store) =>
    reply(() => rpc(store, "meetings/shareTranscript", { id })),
  deleteMeetingTranscript: ([id], store) =>
    reply(() => rpc(store, "meetings/deleteTranscript", { id })),
};
