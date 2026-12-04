import { canLeaveMeeting } from "@rakazo/contracts";
import { meetingPlatformNames, transcriptTime } from "@rakazo/core/meeting-display";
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
    return {
      loaded: true,
      enabled: list.enabled,
      meetings: list.meetings.map((meeting) => ({
        ...meeting,
        platform: meetingPlatformNames[meeting.platform],
        canLeave: canLeaveMeeting(meeting.status),
        error: meeting.error ?? "",
      })),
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
