import type { ConnectorTool } from "@rakazo/adapter-kit";
import { CalendarActions } from "@rakazo/contracts";
import * as z from "zod";

const descriptions: Record<keyof typeof CalendarActions, string> = {
  list_calendars:
    "List calendars and their account identities and write permissions. Choose device for the phone or computer the owner is chatting from, or connected for cloud accounts.",
  list_calendar_events:
    "List upcoming calendar occurrences in a date/time window of up to 31 days. Use an exact calendar reference returned by list_calendars.",
  create_calendar_event:
    "Create an event in one explicitly chosen writable calendar. Use list_calendars for its exact reference. Timed events use offset ISO timestamps and an IANA time zone. All-day events use dates with an exclusive end. Supports daily or weekly recurrence. If the selected calendar is unavailable, ask before choosing another. If the result is uncertain, check before trying again.",
  list_reminders:
    "List the lists in the owner's device Reminders app, or the incomplete reminders in one exact list. Use this to resolve the list and reminder before changing one.",
  create_reminder:
    "Add a reminder to exactly one writable list in the owner's device Reminders app, only when they ask for it there. Use list_reminders to resolve the list. To remind them yourself, use schedule_create.",
  complete_reminder:
    "Complete one reminder in exactly one list on the owner's device. Use list_reminders to resolve both ids.",
};

export const personalCalendarTools: ConnectorTool[] = Object.entries(CalendarActions).map(
  ([name, schema]) => ({
    name,
    description: descriptions[name as keyof typeof CalendarActions],
    inputSchema: z.toJSONSchema(schema, { io: "input" }),
    readOnly: name.startsWith("list_"),
  }),
);
