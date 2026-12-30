import { createHash } from "node:crypto";
import type { MeetingAttendance, MeetingTurn } from "@rakazo/contracts";
import { MeetingAttendanceSchema, MeetingTurnSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { JsonColumnMismatchError, readJsonColumn, reportJsonColumnOnce } from "@rakazo/db";

export const MEETING_TRANSCRIPT_STORAGE_PREFIX = "meeting-transcript:";

export function meetingTranscriptStorageKey(id: string) {
  return MEETING_TRANSCRIPT_STORAGE_PREFIX + id;
}

export function meetingTranscriptArtifact(
  row: {
    id: string;
    spaceId: string;
    userId: string;
    botId: string;
    createdAt: Date;
    closedAt: Date | null;
  },
  turns: MeetingTurn[],
) {
  const text = meetingTranscriptText(turns);
  const time = (row.closedAt ?? row.createdAt).toISOString().slice(0, 16).replace("T", " ");
  return {
    spaceId: row.spaceId,
    userId: row.userId,
    botId: row.botId,
    name: `Meeting transcript ${time} UTC.txt`,
    mimeType: "text/plain",
    size: Buffer.byteLength(text),
    hash: createHash("sha256").update(text).digest("hex"),
    storageKey: meetingTranscriptStorageKey(row.id),
    meetingSessionId: row.id,
    standalone: true,
  };
}

export function readMeetingTurns(id: string, transcript: string) {
  const row = { table: "meeting_sessions", column: "transcript", id };
  try {
    let value: unknown;
    try {
      value = JSON.parse(transcript);
    } catch (error) {
      if (error instanceof SyntaxError) throw new JsonColumnMismatchError(row);
      throw error;
    }
    return readJsonColumn(MeetingTurnSchema.array(), value, row, "reject");
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    reportJsonColumnOnce("Stored meeting transcript is invalid", error.row);
    throw new ClientError("SERVICE_UNAVAILABLE", "This transcript couldn’t be read.");
  }
}

export function meetingTranscriptText(turns: readonly MeetingTurn[]) {
  return turns
    .map(({ speaker, startMs, text }) => `[${clock(startMs)}] ${speaker}: ${text}`)
    .join("\n");
}

/** Attendees as the model reads them, with the same clock as the transcript lines. */
const MODEL_ATTENDEES = 50;
const MODEL_STAYS = 10;

export function meetingAttendeesForModel({ attendees, complete }: MeetingAttendance) {
  const cut =
    attendees.length > MODEL_ATTENDEES ||
    attendees.some(({ intervals }) => intervals.length > MODEL_STAYS);
  return {
    attendees: attendees.slice(0, MODEL_ATTENDEES).map(({ name, host, intervals }) => ({
      name,
      ...(host && { host }),
      in_call: intervals
        .slice(0, MODEL_STAYS)
        .map(
          ({ joinedMs, leftMs }) =>
            `${clock(joinedMs)}-${leftMs === undefined ? "end" : clock(leftMs)}`,
        ),
    })),
    attendees_complete: complete && !cut,
  };
}

function clock(ms: number) {
  const seconds = Math.floor(ms / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Who attended, or null when nobody was recorded or what is stored cannot be read. */
export function readMeetingAttendance(id: string, attendees: string | null) {
  if (attendees === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(attendees);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return readJsonColumn<MeetingAttendance | null>(
    MeetingAttendanceSchema,
    value,
    { table: "meeting_sessions", column: "attendees", id },
    { fallback: null },
  );
}
