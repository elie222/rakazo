import { i18n } from "@lingui/core";
import type { MeetingPlatform, MeetingStatus } from "@rakazo/contracts";
import type { MeetingCalendarAction } from "@rakazo/core";
import { meetingPlatformNames } from "@rakazo/core";
import {
  meetingCalendarActionMessages,
  meetingCalendarStatusMessage,
  meetingStatusMessages,
} from "./meeting-status.js";

export type { MeetingCalendarAction } from "@rakazo/core";
export { meetingCalendarActions, transcriptTime } from "@rakazo/core";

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

export function meetingAttendeesLabel(
  attendance: { attendees?: readonly { name: string }[]; attendeesComplete?: boolean },
  locale = i18n.locale || "en",
): string | undefined {
  if (!attendance.attendees?.length) return;
  const names = new Intl.ListFormat(locale, { type: "conjunction" }).format(
    attendance.attendees.map(({ name }) => name),
  );
  return attendance.attendeesComplete
    ? i18n._({ id: "Attended by {names}", message: "Attended by {names}", values: { names } })
    : i18n._({
        id: "Attended by {names} and possibly others",
        message: "Attended by {names} and possibly others",
        values: { names },
      });
}
