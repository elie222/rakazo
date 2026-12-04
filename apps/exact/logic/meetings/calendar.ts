import { meetingCalendarActions, meetingPlatformNames } from "@rakazo/core/meeting-display";
import {
  meetingCalendarActionMessages,
  meetingCalendarStatusMessage,
} from "@rakazo/i18n/meeting-status";
import type { Sources } from "../../app.contract.d.ts";
import { ApiError, reply, rpc } from "../api/client.ts";

// Reading upcoming events can wait for 15 seconds on the configured calendar.
const CALENDAR_READ_TIMEOUT = 20_000;
// A selection can read the event before its 60-second calendar sync.
const CALENDAR_WRITE_TIMEOUT = 75_000;

export const calendarSources: Pick<
  Sources,
  "calendarAvailability" | "upcomingMeetings" | "updateUpcomingMeeting"
> = {
  calendarAvailability: async ([botId, space], store) => {
    if (!space) return { available: false };
    try {
      return await rpc(store, "meetingCalendar/status", { botId }, { space });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return { available: false };
      throw error;
    }
  },
  upcomingMeetings: async ([botId, space, timeZone], store) => {
    const data = await rpc(
      store,
      "meetingCalendar/upcoming",
      { botId },
      { space, timeout: CALENDAR_READ_TIMEOUT },
    );
    const date = new Intl.DateTimeFormat("en-US", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: timeZone || undefined,
    });
    return {
      loaded: true,
      available: data.available,
      connected: data.connected,
      calendarLabel: data.calendarLabel,
      connecting: data.connecting === true,
      disconnecting: data.disconnecting === true,
      events: data.events.map((event) => {
        const actions = meetingCalendarActions(event);
        return {
          id: event.id,
          title: event.title,
          timeLabel: date.format(event.startsAt),
          platform: meetingPlatformNames[event.platform],
          status: meetingCalendarStatusMessage(event)?.message ?? "",
          canShare: actions.includes("once") || actions.includes("series"),
          actions: actions.map((kind) => ({
            key: kind,
            label: meetingCalendarActionMessages[kind].message,
          })),
        };
      }),
    };
  },
  updateUpcomingMeeting: ([botId, space, eventId, choice, shareTranscript], store) =>
    reply(async () => {
      const event = { botId, eventId };
      const options = { space, timeout: CALENDAR_WRITE_TIMEOUT };
      if (choice === "skip") await rpc(store, "meetingCalendar/skip", event, options);
      else if (choice === "removeSeries")
        await rpc(store, "meetingCalendar/removeSeries", event, options);
      else if (choice === "once" || choice === "series")
        await rpc(
          store,
          "meetingCalendar/select",
          { ...event, scope: choice, shareTranscript },
          options,
        );
    }),
};
