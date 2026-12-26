import type { MeetingCalendarOccurrence, MeetingPlatform } from "@rakazo/contracts";

export const meetingPlatformNames: Record<MeetingPlatform, string> = {
  zoom: "Zoom",
  google_meet: "Google Meet",
  microsoft_teams: "Microsoft Teams",
};

/** A turn's offset into the meeting: "4:05", or "1:02:03" once it passes an hour. */
export function transcriptTime(offsetMs: number): string {
  const total = Math.floor(Math.max(0, offsetMs) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

export type MeetingCalendarAction = "once" | "series" | "skip" | "removeSeries";

export function meetingCalendarActions(
  event: Pick<MeetingCalendarOccurrence, "selection" | "recurring" | "automatic">,
): MeetingCalendarAction[] {
  if (event.automatic) return event.recurring ? ["once", "series", "skip"] : ["once", "skip"];
  if (event.selection === "series") return ["skip", "removeSeries"];
  if (event.selection === "once") return event.recurring ? ["series", "skip"] : ["skip"];
  return event.recurring ? ["once", "series"] : ["once"];
}
