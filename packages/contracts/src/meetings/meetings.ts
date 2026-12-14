import { oc } from "@orpc/contract";
import { z } from "zod";

// The service that hosts the meeting. Product labels live in core's meeting platform catalog.
export const MeetingPlatformSchema = z.enum(["zoom", "google_meet", "microsoft_teams"]);
export type MeetingPlatform = z.infer<typeof MeetingPlatformSchema>;

export const MeetingStatusSchema = z.enum([
  "scheduled",
  "joining",
  "waiting",
  "joined",
  "leaving",
  "processing",
  "ready",
  "failed",
  "ended",
]);
export type MeetingStatus = z.infer<typeof MeetingStatusSchema>;

/** Statuses after the bot has left the call; there is nothing left to leave. */
export const MEETING_LEFT_STATUSES = [
  "processing",
  "ready",
  "ended",
] as const satisfies readonly MeetingStatus[];

export function hasLeftMeeting(status: string): boolean {
  return (MEETING_LEFT_STATUSES as readonly string[]).includes(status);
}

export function canLeaveMeeting(status: MeetingStatus): boolean {
  return status === "joining" || status === "waiting" || status === "joined";
}

export const MeetingTurnSchema = z.object({
  speaker: z.string().max(256),
  startMs: z.number().int().nonnegative(),
  text: z.string().max(32_000),
});
export type MeetingTurn = z.infer<typeof MeetingTurnSchema>;

/** Someone the meeting provider saw in the call, whether or not they spoke. */
const MeetingAttendeeSchema = z.object({
  name: z.string().max(256),
  host: z.boolean().optional(),
  /** Times in the call, from the start of the recording; an open interval had no leave. */
  intervals: z
    .array(
      z.object({
        joinedMs: z.number().int().nonnegative(),
        leftMs: z.number().int().nonnegative().optional(),
      }),
    )
    .max(100),
});
export type MeetingAttendee = z.infer<typeof MeetingAttendeeSchema>;

/** What the provider reported about who attended; `complete` is false when it saw only part. */
export const MeetingAttendanceSchema = z.object({
  attendees: z.array(MeetingAttendeeSchema).max(1000),
  complete: z.boolean(),
});
export type MeetingAttendance = z.infer<typeof MeetingAttendanceSchema>;

export const MeetingSessionSafetySchema = z.object({
  muted: z.boolean().default(false),
  cameraOff: z.boolean().default(false),
  awaitingTrustConfirmation: z.boolean().default(false),
  initiatedByRoutine: z.boolean().default(false),
  /** The user trusted this meeting, so calendar changes no longer ask again. */
  trustConfirmed: z.boolean().default(false),
});
export type MeetingSessionSafety = z.infer<typeof MeetingSessionSafetySchema>;

const MeetingControlActionSchema = z.enum([
  "disableInteractivity",
  "enableInteractivity",
  "turnOffCamera",
  "confirmTrust",
]);
export type MeetingControlAction = z.infer<typeof MeetingControlActionSchema>;

const meeting = z.object({
  id: z.string(),
  platform: MeetingPlatformSchema,
  status: MeetingStatusSchema,
  createdAt: z.number(),
  transcriptAvailable: z.boolean(),
  error: z.string().optional(),
  safety: MeetingSessionSafetySchema.optional(),
});

const session = z.object({ id: z.string().min(1).max(128) });
const bot = z.object({ botId: z.string().min(1).max(128) });
const transcript = z.object({
  turns: z.array(MeetingTurnSchema),
  artifactAvailable: z.boolean().optional(),
  /** Absent when the provider reported nobody, as for meetings recorded before this existed. */
  attendees: z.array(MeetingAttendeeSchema).optional(),
  attendeesComplete: z.boolean().optional(),
});

export const meetingsRpc = {
  meetings: {
    list: oc.input(bot).output(z.object({ enabled: z.boolean(), meetings: z.array(meeting) })),
    join: oc
      .input(
        bot.extend({ url: z.string().min(1).max(2048), shareTranscript: z.boolean().optional() }),
      )
      .output(z.void()),
    leave: oc.input(session).output(z.void()),
    control: oc
      .input(session.extend({ action: MeetingControlActionSchema }))
      .output(z.object({ safety: MeetingSessionSafetySchema, requiresRejoin: z.boolean() })),
    transcript: oc.input(session).output(transcript),
    shareTranscript: oc.input(session).output(z.void()),
    deleteTranscript: oc.input(session).output(z.void()),
    /**
     * @deprecated Ask in the bot's chat on current clients. Keep this until supported
     * mobile runtimes can all receive a client that no longer calls it.
     */
    ask: oc
      .input(session.extend({ question: z.string().trim().min(1).max(4000) }))
      .output(z.object({ answer: z.string() })),
  },
};
