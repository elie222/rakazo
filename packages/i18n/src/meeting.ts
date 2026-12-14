import { i18n } from "@lingui/core";
import type {
  MeetingControlAction,
  MeetingPlatform,
  MeetingSessionSafety,
  MeetingStatus,
} from "@rakazo/contracts";
import type { MeetingCalendarAction } from "@rakazo/core";
import { meetingPlatformNames } from "@rakazo/core";
import {
  meetingCalendarActionMessages,
  meetingCalendarStatusMessage,
  meetingControlActionMessages,
  meetingStatusMessages,
} from "./meeting-status.js";

export type { MeetingControlAction } from "@rakazo/contracts";
export type { MeetingCalendarAction } from "@rakazo/core";
export { meetingCalendarActions, meetingControlActions, transcriptTime } from "@rakazo/core";

export function meetingPlatformLabel(platform: MeetingPlatform): string {
  return meetingPlatformNames[platform];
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

export function meetingControlActionLabel(action: MeetingControlAction) {
  return i18n._(meetingControlActionMessages[action]);
}

export function meetingSafetyLabel(safety?: MeetingSessionSafety | null): string | undefined {
  if (!safety) return undefined;
  const parts: string[] = [];
  if (safety.muted) parts.push(i18n._({ id: "Muted", message: "Muted" }));
  if (safety.cameraOff) parts.push(i18n._({ id: "Camera off", message: "Camera off" }));
  if (safety.awaitingTrustConfirmation) {
    parts.push(i18n._({ id: "Trust check needed", message: "Trust check needed" }));
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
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
