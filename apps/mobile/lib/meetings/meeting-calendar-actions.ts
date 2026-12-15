import type { RpcOutput } from "@rakazo/contracts";
import type { MeetingCalendarAction, MeetingControlAction } from "@rakazo/i18n/meeting";
import {
  meetingCalendarActionLabel,
  meetingCalendarActions,
  meetingControlActionLabel,
  meetingControlActions,
} from "@rakazo/i18n/meeting";

export type MeetingCalendarScreenAction =
  | { kind: "connect" | "disconnect" }
  | { kind: MeetingCalendarAction; eventId: string }
  | { kind: "control"; sessionId: string; control: MeetingControlAction };

type UpcomingEvent = RpcOutput<"meetingCalendar/upcoming">["events"][number];

/** Everything one upcoming meeting offers: its own controls when booked, then join choices. */
export function meetingCalendarRowActions(
  event: UpcomingEvent,
): Array<{ label: string; action: MeetingCalendarScreenAction }> {
  const sessionId = event.scheduled ? event.sessionId : undefined;
  return [
    ...(sessionId
      ? meetingControlActions("scheduled", event.safety).map((control) => ({
          label: meetingControlActionLabel(control),
          action: { kind: "control" as const, sessionId, control },
        }))
      : []),
    ...meetingCalendarActions(event).map((kind) => ({
      label: meetingCalendarActionLabel(kind),
      action: { kind, eventId: event.id },
    })),
  ];
}
