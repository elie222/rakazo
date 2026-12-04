import type { MeetingStatus } from "@rakazo/contracts";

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
