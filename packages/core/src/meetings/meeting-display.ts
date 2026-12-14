import type {
  MeetingCalendarOccurrence,
  MeetingControlAction,
  MeetingPlatform,
  MeetingSessionSafety,
  MeetingStatus,
} from "@rakazo/contracts";
import { canLeaveMeeting, hasLeftMeeting } from "@rakazo/contracts";
import { emailMatchesAllowedDomains } from "../account/organization-domains.js";
import { ClientError } from "../primitives/client-error.js";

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
  event: Pick<MeetingCalendarOccurrence, "selection" | "recurring">,
): MeetingCalendarAction[] {
  if (event.selection === "series") return ["skip", "removeSeries"];
  if (event.selection === "once") return event.recurring ? ["series", "skip"] : ["skip"];
  return event.recurring ? ["once", "series"] : ["once"];
}

/** Calls with at least this many attendees join listen-only until the user trusts the meeting. */
export const LARGE_MEETING_ATTENDEE_THRESHOLD = 10;

interface MeetingTrustCalendarEvent {
  organizerEmail?: string | null;
  organizerIsSelf?: boolean;
  attendeeEmails?: readonly string[];
  attendeeCount?: number;
}

const DEFAULT_SESSION_SAFETY: MeetingSessionSafety = {
  muted: false,
  cameraOff: false,
  awaitingTrustConfirmation: false,
  initiatedByRoutine: false,
  trustConfirmed: false,
};

function isLargeOrExternalMeeting(context: {
  actorEmail?: string | null;
  organizationAllowedDomains?: readonly string[];
  calendarEvent?: MeetingTrustCalendarEvent | null;
}): boolean {
  const event = context.calendarEvent;
  if (!event) return false;
  const organizerEmail = event.organizerEmail?.trim().toLowerCase() || null;
  const attendeeEmails = (event.attendeeEmails ?? [])
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  const attendeeCount = Math.max(event.attendeeCount ?? 0, attendeeEmails.length);
  if (attendeeCount >= LARGE_MEETING_ATTENDEE_THRESHOLD) return true;

  const allowedDomains = context.organizationAllowedDomains ?? [];
  if (allowedDomains.length > 0) {
    if (!organizerEmail || !emailMatchesAllowedDomains(organizerEmail, allowedDomains)) return true;
    return attendeeEmails.some((email) => !emailMatchesAllowedDomains(email, allowedDomains));
  }

  const actorEmail = context.actorEmail?.trim().toLowerCase() || null;
  const isSelf =
    event.organizerIsSelf === true ||
    Boolean(organizerEmail && actorEmail && organizerEmail === actorEmail);
  return !isSelf;
}

/** Initial safety state for a meeting join: routines always mute; large/external calls mute and ask trust. */
export function initialMeetingSafety(
  context: {
    actorEmail?: string | null;
    organizationAllowedDomains?: readonly string[];
    calendarEvent?: MeetingTrustCalendarEvent | null;
  },
  options?: { source?: "user" | "routine" },
): MeetingSessionSafety {
  if (options?.source === "routine") {
    return {
      muted: true,
      cameraOff: false,
      awaitingTrustConfirmation: false,
      initiatedByRoutine: true,
      trustConfirmed: false,
    };
  }
  if (isLargeOrExternalMeeting(context)) {
    return {
      muted: true,
      cameraOff: false,
      awaitingTrustConfirmation: true,
      initiatedByRoutine: false,
      trustConfirmed: false,
    };
  }
  return { ...DEFAULT_SESSION_SAFETY };
}

/**
 * Keeps a meeting's saved safety while its calendar event changes. A bot that can still speak
 * goes listen-only and asks again when the event becomes large or external, unless the user
 * already trusted this meeting. Saved choices are never loosened.
 */
export function reconcileMeetingSafety(
  saved: MeetingSessionSafety | null | undefined,
  fresh: MeetingSessionSafety,
): MeetingSessionSafety {
  if (!saved) return fresh;
  if (saved.initiatedByRoutine || saved.trustConfirmed || saved.muted) return saved;
  if (!fresh.awaitingTrustConfirmation) return saved;
  return { ...saved, muted: true, awaitingTrustConfirmation: true };
}

export function meetingSafetyCapabilities(
  safety?: Pick<MeetingSessionSafety, "muted" | "cameraOff"> | null,
) {
  return {
    allowVoice: !safety?.muted,
    allowChat: !safety?.muted,
    allowCamera: !safety?.cameraOff,
  };
}

export function hasActiveMeetingSafety(safety?: MeetingSessionSafety | null): boolean {
  return Boolean(
    safety &&
      (safety.muted ||
        safety.cameraOff ||
        safety.awaitingTrustConfirmation ||
        safety.initiatedByRoutine),
  );
}

/** Per-meeting control actions available on a scheduled or active meeting row. */
export function meetingControlActions(
  status: MeetingStatus,
  safety?: MeetingSessionSafety | null,
): MeetingControlAction[] {
  if (status !== "scheduled" && !canLeaveMeeting(status)) return [];
  const actions: MeetingControlAction[] = [];
  if (!safety?.muted) {
    actions.push("disableInteractivity");
  } else if (status === "scheduled" && !safety.initiatedByRoutine) {
    actions.push("enableInteractivity");
  }
  if (!safety?.cameraOff) actions.push("turnOffCamera");
  if (safety?.awaitingTrustConfirmation) actions.push("confirmTrust");
  return actions;
}

/**
 * Applies a per-meeting control action.
 * Enable interactivity works only while scheduled; once joining or in the call, quit and add again.
 */
export function applyMeetingControlAction(
  status: MeetingStatus,
  current: MeetingSessionSafety | null | undefined,
  action: MeetingControlAction,
): { safety: MeetingSessionSafety; requiresRejoin: boolean } {
  if (hasLeftMeeting(status) || status === "failed" || status === "leaving") {
    throw new ClientError("CONFLICT", "This meeting is no longer active.");
  }
  const base = current ?? DEFAULT_SESSION_SAFETY;
  switch (action) {
    case "disableInteractivity":
      return {
        safety: { ...base, muted: true, awaitingTrustConfirmation: false },
        requiresRejoin: false,
      };
    case "enableInteractivity":
      if (status !== "scheduled") {
        throw new ClientError(
          "CONFLICT",
          "Interactivity cannot be re-enabled once the bot is joining or in the meeting. Quit and add it again to turn it back on.",
        );
      }
      if (base.initiatedByRoutine) {
        throw new ClientError("FORBIDDEN", "Meetings started by a routine stay listen-only.");
      }
      return {
        safety: {
          ...base,
          muted: false,
          awaitingTrustConfirmation: false,
          trustConfirmed: base.trustConfirmed || base.awaitingTrustConfirmation,
        },
        requiresRejoin: false,
      };
    case "turnOffCamera":
      return { safety: { ...base, cameraOff: true }, requiresRejoin: false };
    case "confirmTrust":
      if (base.initiatedByRoutine) {
        throw new ClientError("FORBIDDEN", "Meetings started by a routine stay listen-only.");
      }
      if (status === "scheduled") {
        return {
          safety: { ...base, muted: false, awaitingTrustConfirmation: false, trustConfirmed: true },
          requiresRejoin: false,
        };
      }
      return {
        safety: { ...base, awaitingTrustConfirmation: false, trustConfirmed: true },
        requiresRejoin: base.muted,
      };
  }
}
