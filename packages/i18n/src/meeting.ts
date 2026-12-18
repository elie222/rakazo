import { i18n } from "@lingui/core";
import type { Bot, MeetingAction, MeetingPlatform, MeetingStatus } from "@rakazo/contracts";
import type { MeetingCalendarAction } from "@rakazo/core";
import { meetingPlatformNames } from "@rakazo/core";
import {
  meetingActionMessages,
  meetingCalendarActionMessages,
  meetingCalendarStatusMessage,
  meetingStatusMessages,
} from "./meeting-status.js";
import { errorText } from "./user-error.js";

export type { MeetingCalendarAction } from "@rakazo/core";
export { meetingCalendarActions, transcriptTime } from "@rakazo/core";

export function meetingLinkNotice() {
  return i18n._({
    id: "Get permission to record. Everyone in this space can read the transcript.",
  });
}

export function meetingSetup(reason: "provider" | "space" | "calendar" | undefined) {
  const guide = "https://rakazo.com/docs/self-host-meetings/";
  if (reason === "calendar") {
    return {
      title: i18n._({ id: "Auto-join calendar meetings" }),
      description: i18n._({
        id: "Set up calendar access so your bot can join upcoming meetings automatically.",
      }),
      url: `${guide}#schedule-calendar-meetings`,
    };
  }
  return {
    title: i18n._({ id: "Join by link" }),
    description:
      reason === "space"
        ? i18n._({
            id: "A meeting provider is connected. Ask the server administrator to enable this Space.",
          })
        : reason === "provider"
          ? i18n._({
              id: "Connect a meeting provider on the server to join Google Meet, Zoom or Microsoft Teams calls.",
            })
          : i18n._({ id: "Joining meetings by link is off for this Space." }),
    url: `${guide}#configure-a-deployment`,
  };
}

export function meetingPlatformLabel(platform: MeetingPlatform): string {
  return meetingPlatformNames[platform];
}

export function meetingActionLabel(action: MeetingAction): string {
  return i18n._(meetingActionMessages[action]);
}

export function meetingStatusLabel(status: MeetingStatus): string {
  return i18n._(meetingStatusMessages[status]);
}

export function meetingTime(utcMs: number, locale = i18n.locale || "en"): string {
  return new Date(utcMs).toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function meetingCalendarStatusLabel(
  event: Parameters<typeof meetingCalendarStatusMessage>[0],
) {
  const message = meetingCalendarStatusMessage(event);
  return message && i18n._(message);
}

export function meetingCalendarSharingNotice(actions: readonly MeetingCalendarAction[]) {
  if (!actions.includes("once") && !actions.includes("series")) return;
  return i18n._({
    id: "Choosing a join option shares transcripts with this Space.",
    message: "Choosing a join option shares transcripts with this Space.",
  });
}

export function meetingCalendarActionLabel(action: MeetingCalendarAction) {
  return i18n._(meetingCalendarActionMessages[action]);
}

export function meetingAttendeesLabel(
  attendance: { attendees?: readonly { name: string }[]; attendeesComplete?: boolean },
  locale = i18n.locale || "en",
): string | undefined {
  if (!attendance.attendees?.length) return;
  const names = nameList(
    attendance.attendees.map(({ name }) => name),
    locale,
  );
  return attendance.attendeesComplete
    ? i18n._({ id: "Attended by {names}", message: "Attended by {names}", values: { names } })
    : i18n._({
        id: "Attended by {names} and possibly others",
        message: "Attended by {names} and possibly others",
        values: { names },
      });
}

function nameList(names: string[], locale: string) {
  // Not every mobile engine has ListFormat; a plain list still reads.
  if (typeof Intl.ListFormat === "function") {
    return new Intl.ListFormat(locale, { type: "conjunction" }).format(names);
  }
  const last = names.at(-1) ?? "";
  if (names.length < 2) return last;
  return i18n._({
    id: "{names} and {last}",
    message: "{names} and {last}",
    values: { names: names.slice(0, -1).join(", "), last },
  });
}

export function recordingConsent({
  name,
  conversationMode,
}: Pick<Bot, "name"> & { conversationMode?: Bot["conversationMode"] }) {
  if (!conversationMode)
    return i18n._({
      id: "Chat privacy could not be verified. Get permission to record and transcribe. A copy of the audio is saved on this device. Sending to chat is disabled.",
    });
  return conversationMode === "private"
    ? i18n._({
        id: "Get permission to record, transcribe and send to your private chat with {name}. A copy of the audio is saved on this device.",
        values: { name },
      })
    : i18n._({
        id: "Get permission to record, transcribe and send to the shared chat with {name}. A copy of the audio is saved on this device.",
        values: { name },
      });
}

export function transcriptionPaused({
  consentRequired,
  captionStorageFailed,
  transcriptionError,
}: {
  transcriptionError?: unknown;
  consentRequired: boolean;
  captionStorageFailed: boolean;
}) {
  if (captionStorageFailed)
    return i18n._({
      id: "Transcription paused. Could not read saved audio or save captions on this device.",
    });
  if (consentRequired)
    return i18n._({ id: "Review AI data sharing in Account settings to resume transcription." });
  const reason = errorText(transcriptionError, "");
  return reason
    ? i18n._({ id: "Transcription paused. {reason}", values: { reason } })
    : i18n._({ id: "Transcription paused" });
}

type RecordingStatus = {
  destinationChanged: boolean;
  audienceUnknown: boolean;
  phase: "loading" | "ready" | "starting" | "recording" | "saving" | "stopped";
  problem?: "storage" | "busy" | "locked" | "microphone" | "interrupted" | "export";
  storageFailed: boolean;
  quiet: boolean;
  savedMs: number;
  duration: string;
  multipart: boolean;
  text: string;
  complete: boolean;
};

export function recordingStatus(state: RecordingStatus) {
  const status = captureStatus(state);
  if (state.phase !== "stopped" || state.storageFailed || state.problem === "storage")
    return status;
  const warning = sendWarning(state);
  if (!warning) return status;
  return state.problem ? [status, warning].join(" ") : warning;
}

function captureStatus(state: RecordingStatus) {
  const values = { duration: state.duration };
  if (state.storageFailed || state.problem === "storage")
    return i18n._({
      id: "Storage error. Only {duration} confirmed saved.",
      message: "Storage error. Only {duration} confirmed saved.",
      values,
    });
  if (state.problem === "busy")
    return i18n._({
      id: "The microphone is in use. End the call or dictation first.",
      message: "The microphone is in use. End the call or dictation first.",
    });
  if (state.problem === "locked")
    return i18n._({
      id: "This recording is already open. Close it there first.",
      message: "This recording is already open. Close it there first.",
    });
  if (state.problem === "microphone")
    return i18n._({
      id: "Could not start recording. Check microphone access.",
      message: "Could not start recording. Check microphone access.",
    });
  if (state.problem === "export")
    return i18n._({
      id: "Could not export audio. The recording is still here.",
      message: "Could not export audio. The recording is still here.",
    });
  if (state.problem === "interrupted")
    return i18n._({
      id: "Recording interrupted. {duration} saved.",
      message: "Recording interrupted. {duration} saved.",
      values,
    });
  if (state.phase === "ready") return "";
  if (state.phase === "loading")
    return i18n._({ id: "Loading recordings…", message: "Loading recordings…" });
  if (state.phase === "starting")
    return i18n._({ id: "Opening recording…", message: "Opening recording…" });
  if (state.phase === "saving") return i18n._({ id: "Saving…", message: "Saving…" });
  if (state.phase === "recording" && state.quiet)
    return i18n._({
      id: "No sound detected. Check your microphone. {duration} saved.",
      message: "No sound detected. Check your microphone. {duration} saved.",
      values,
    });
  if (state.phase === "recording")
    return state.savedMs
      ? i18n._({
          id: "Recording · {duration} saved on this device",
          message: "Recording · {duration} saved on this device",
          values,
        })
      : i18n._({ id: "Waiting for microphone audio…", message: "Waiting for microphone audio…" });
  if (!state.savedMs) return i18n._({ id: "No audio recorded.", message: "No audio recorded." });
  if (state.complete && !state.text)
    return i18n._({
      id: "No speech detected. Audio saved.",
      message: "No speech detected. Audio saved.",
    });
  return i18n._({
    id: "{duration} saved on this device",
    message: "{duration} saved on this device",
    values,
  });
}

function sendWarning(state: RecordingStatus) {
  if (state.destinationChanged || state.audienceUnknown)
    return i18n._({
      id: "The original chat could not be verified. Your recording is saved here and cannot be sent.",
    });
  if (state.multipart)
    return i18n._({
      id: "This transcript will be sent in multiple messages.",
      message: "This transcript will be sent in multiple messages.",
    });
}
