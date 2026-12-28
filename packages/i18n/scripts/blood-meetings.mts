import { writeFile } from "node:fs/promises";
import { canLeaveMeeting, MeetingCalendarOccurrenceSchema } from "@rakazo/contracts";
import { meetingCalendarActions, meetingPlatformNames } from "@rakazo/core/meeting-display";
import {
  meetingCalendarActionMessages,
  meetingCalendarStatusMessage,
  meetingStatusMessages,
} from "../src/meeting-status.ts";

const status = Object.fromEntries(
  (Object.keys(meetingStatusMessages) as (keyof typeof meetingStatusMessages)[]).map((key) => [
    key,
    { label: meetingStatusMessages[key].message, leave: canLeaveMeeting(key) },
  ]),
);
// Generate the same action and status tables used by Electron for every occurrence.
const actions: Record<string, { key: string; label: string }[]> = {};
const labels: Record<string, string> = {};
const flags = [false, true];
const selections = MeetingCalendarOccurrenceSchema.shape.selection.options;
for (const selection of selections) {
  for (const recurring of flags) {
    for (const automatic of flags) {
      actions[`${selection}:${recurring}:${automatic}`] = meetingCalendarActions({
        selection,
        recurring,
        automatic,
      }).map((key) => ({ key, label: meetingCalendarActionMessages[key].message }));
    }
  }
  for (const scheduled of flags) {
    for (const quotaReached of flags) {
      labels[`${selection}:${scheduled}:${quotaReached}`] =
        meetingCalendarStatusMessage({ selection, scheduled, quotaReached })?.message ?? "Choose";
    }
  }
}
await writeFile(
  `${process.argv[2]}/meetings.json`,
  JSON.stringify({ platform: meetingPlatformNames, status, actions, labels }),
);
