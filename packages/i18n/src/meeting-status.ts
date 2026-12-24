import type { MeetingAction, MeetingCalendarOccurrence, MeetingStatus } from "@rakazo/contracts";

export const meetingStatusMessages = {
  scheduled: /* i18n */ { id: "Scheduled", message: "Scheduled" },
  joining: /* i18n */ { id: "Joining…", message: "Joining…" },
  waiting: /* i18n */ { id: "Waiting for admission", message: "Waiting for admission" },
  joined: /* i18n */ { id: "In the meeting", message: "In the meeting" },
  leaving: /* i18n */ { id: "Leaving…", message: "Leaving…" },
  processing: /* i18n */ { id: "Preparing transcript…", message: "Preparing transcript…" },
  ready: /* i18n */ { id: "Transcript ready", message: "Transcript ready" },
  failed: /* i18n */ { id: "Meeting failed", message: "Meeting failed" },
  ended: /* i18n */ { id: "Meeting ended", message: "Meeting ended" },
} satisfies Record<MeetingStatus, { id: string; message: string }>;

/** What a bot may do when addressed by voice in a meeting, as a Space's owner turns it on. */
export const meetingActionMessages = {
  read_calendar: /* i18n */ { id: "Read calendar", message: "Read calendar" },
  create_calendar_event: /* i18n */ {
    id: "Create calendar events",
    message: "Create calendar events",
  },
  web_search: /* i18n */ { id: "Search the web", message: "Search the web" },
  recall_memory: /* i18n */ { id: "Recall memory", message: "Recall memory" },
  send_email: /* i18n */ { id: "Send email", message: "Send email" },
} satisfies Record<MeetingAction, { id: string; message: string }>;

const calendarStatus = {
  anotherBot: /* i18n */ { id: "Another bot", message: "Another bot" },
  skipped: /* i18n */ { id: "Skipped", message: "Skipped" },
  quotaReached: /* i18n */ { id: "Space limit reached", message: "Space limit reached" },
  selected: /* i18n */ { id: "Selected", message: "Selected" },
};

export function meetingCalendarStatusMessage({
  selection,
  scheduled,
  quotaReached,
}: Pick<MeetingCalendarOccurrence, "selection" | "scheduled" | "quotaReached">) {
  if (selection === "another_bot") return calendarStatus.anotherBot;
  if (selection === "skipped") return calendarStatus.skipped;
  if (scheduled) return meetingStatusMessages.scheduled;
  if (quotaReached) return calendarStatus.quotaReached;
  return selection === "none" ? undefined : calendarStatus.selected;
}

export const meetingCalendarActionMessages = {
  once: /* i18n */ { id: "Join this meeting", message: "Join this meeting" },
  series: /* i18n */ { id: "Join this series", message: "Join this series" },
  skip: /* i18n */ { id: "Skip this meeting", message: "Skip this meeting" },
  removeSeries: /* i18n */ { id: "Stop joining this series", message: "Stop joining this series" },
};
