import { oc } from "@orpc/contract";
import { z } from "zod";
import { MeetingPlatformSchema } from "./meetings.js";

export const MEETING_CALENDAR_CALLBACK_PATH = "/api/meetings/calendar/oauth/callback";
export const MEETING_CALENDAR_RETURN_PARAM = "meeting-calendar";
export const DESKTOP_MEETING_CALENDAR_LAUNCH_PATH = "/api/meetings/calendar/oauth/desktop";
export const DESKTOP_MEETING_CALENDAR_DENIED = "rakazo-calendar-denied";
export const DESKTOP_MEETING_CALENDAR_UNAVAILABLE = "rakazo-calendar-unavailable";
export const DESKTOP_MEETING_CALENDAR_FAILED = "rakazo-calendar-failed";
export const MOBILE_MEETING_CALENDAR_CALLBACK_URL = "rakazo://meeting-calendar-oauth";
export const EXACT_MEETING_CALENDAR_CALLBACK_URL = "rakazo-exact://meeting-calendar-oauth";

export const MeetingCalendarOAuthErrorSchema = z.enum(["denied", "unavailable", "failed"]);
export type MeetingCalendarOAuthError = z.infer<typeof MeetingCalendarOAuthErrorSchema>;

export const MeetingCalendarAccountSchema = z.object({
  serverUrl: z.string().trim().min(1).max(2048),
  username: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(1024),
});

export type MeetingCalendarAccount = z.infer<typeof MeetingCalendarAccountSchema>;

const bot = z.object({ botId: z.string().min(1).max(128) });
const event = bot.extend({ eventId: z.string().min(1).max(256) });
export const MeetingCalendarOccurrenceSchema = z.object({
  id: z.string(),
  title: z.string(),
  startsAt: z.number(),
  endsAt: z.number(),
  platform: MeetingPlatformSchema,
  recurring: z.boolean(),
  automatic: z.boolean().optional(),
  selection: z.enum(["none", "once", "series", "skipped", "another_bot"]),
  scheduled: z.boolean(),
  quotaReached: z.boolean().optional(),
});

export type MeetingCalendarOccurrence = z.infer<typeof MeetingCalendarOccurrenceSchema>;

const MeetingCalendarUpcomingSchema = z.object({
  available: z.boolean(),
  connected: z.boolean(),
  connecting: z.boolean().optional(),
  disconnecting: z.boolean().optional(),
  autoJoin: z.enum(["off", "this_bot", "another_bot"]).optional(),
  calendarLabel: z.string(),
  /** `password` calendars connect with a server address and app password instead of OAuth. */
  signIn: z.enum(["oauth", "password"]).optional(),
  events: z.array(MeetingCalendarOccurrenceSchema),
});
export type MeetingCalendarUpcoming = z.infer<typeof MeetingCalendarUpcomingSchema>;

export const meetingCalendarRpc = {
  meetingCalendar: {
    status: oc.input(bot).output(z.object({ available: z.boolean() })),
    upcoming: oc.input(bot).output(MeetingCalendarUpcomingSchema),
    begin: oc
      .input(
        z.discriminatedUnion("client", [
          bot.extend({ client: z.enum(["web", "mobile", "exact"]) }),
          bot.extend({
            client: z.literal("desktop"),
            loopbackPort: z.number().int().min(49_152).max(65_535),
          }),
        ]),
      )
      .output(
        z.object({
          authorizationUrl: z.string(),
          state: z.string(),
        }),
      ),
    complete: oc
      .input(
        z.object({
          state: z.string().min(1).max(128),
          code: z.string().min(1).max(8192),
        }),
      )
      .output(z.void()),
    autoJoin: oc.input(bot.extend({ enabled: z.boolean() })).output(z.void()),
    connectAccount: oc.input(bot.extend(MeetingCalendarAccountSchema.shape)).output(z.void()),
    select: oc
      .input(
        event.extend({
          scope: z.enum(["once", "series"]),
          shareTranscript: z.boolean().optional(),
        }),
      )
      .output(z.void()),
    skip: oc.input(event).output(z.void()),
    removeSeries: oc.input(event).output(z.void()),
    disconnect: oc.input(z.object({})).output(z.void()),
  },
};
