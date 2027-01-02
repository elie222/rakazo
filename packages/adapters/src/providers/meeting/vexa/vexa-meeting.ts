import { createHmac, timingSafeEqual } from "node:crypto";
import type { MeetingJoinRequest, MeetingObservation, MeetingProvider } from "@rakazo/adapter-kit";
import { MeetingJoinRejected } from "@rakazo/adapter-kit";
import type { MeetingTurn } from "@rakazo/contracts";
import { cancelResponseBody, parseRetryAfter, readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";
import { parseMeetingUrl } from "../../../meetings/meeting-link.js";

const id = z.string().regex(/^\d+$/);
const date = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const meeting = z.object({
  id: z.number().int(),
  platform: z.string(),
  native_meeting_id: z.string().nullish(),
  status: z.string(),
  updated_at: date,
  data: z
    .object({
      metadata: z.object({ meetingSessionId: z.string().optional() }).nullish(),
      completion_reason: z.string().nullish(),
      failure_stage: z.string().nullish(),
      reason: z.string().nullish(),
    })
    .nullish(),
});
type Meeting = z.infer<typeof meeting>;
const event = z.object({ data: z.object({ meeting }) });
const transcript = z.object({
  start_time: date.nullish(),
  segments: z.array(
    z.object({
      text: z.string(),
      speaker: z.string().nullish(),
      completed: z.boolean().nullish(),
      source: z.string().nullish(),
      absolute_start_time: date.nullish(),
    }),
  ),
});

const MINUTE = 60_000;
const SIGNATURE_TOLERANCE_MS = 5 * MINUTE;
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

/** Runs `work` while no other process claims or stops the same room. */
export type WithVexaRoom = <T>(
  room: string,
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
) => Promise<T>;

export class VexaMeetingProvider implements MeetingProvider {
  constructor(
    private readonly config: {
      /** Ends with a slash. */
      baseUrl: string;
      apiKey: string;
      webhookSecret: string;
      withRoom: WithVexaRoom;
      fetch?: typeof fetch;
    },
  ) {}

  describe() {
    return {
      id: "vexa",
      contractVersion: "1",
      adapterVersion: "1",
      // Vexa does not yet vouch for its Zoom audio and transcripts.
      capabilities: { platforms: ["google_meet", "microsoft_teams"] as const },
    };
  }

  /**
   * A bot request cannot carry our session ID, but it takes over a planned meeting for the same
   * link along with that meeting's metadata. The plan is labeled before it gets the link, so
   * `find` can recover every meeting that holds a room.
   */
  async join(input: MeetingJoinRequest, signal: AbortSignal) {
    const plan = await this.plan(input.sessionId, signal);
    const room = roomKey(parseMeetingUrl(input.meetingUrl).key);
    const claimed = await this.config.withRoom(room, signal, (held) =>
      this.call(`meetings/${plan}`, held, "PATCH", { meeting_url: input.meetingUrl }),
    );
    await this.accepted(claimed, plan, signal);
    const response = await this.accepted(
      await this.call("bots", signal, "POST", {
        meeting_url: input.meetingUrl,
        bot_name: input.botName.slice(0, 100),
        chat_notice: "Rakazo is capturing audio to create a meeting transcript.",
        chat_notice_first: true,
        transcribe_enabled: true,
        recording_enabled: false,
        automatic_leave: {
          max_wait_for_admission: 3 * MINUTE,
          no_one_joined_timeout: 3 * MINUTE,
          max_bot_time: 120 * MINUTE,
        },
      }),
      plan,
      signal,
    );
    return observe(await this.read(response, meeting, signal), input.sessionId);
  }

  async find(sessionId: string, signal: AbortSignal) {
    const query = new URLSearchParams({
      metadata: JSON.stringify({ meetingSessionId: sessionId }),
    });
    const { meetings } = await this.read(
      await this.call(`meetings?${query}`, signal),
      z.object({ meetings: z.array(meeting) }),
      signal,
    );
    const match = meetings.find((item) => item.data?.metadata?.meetingSessionId === sessionId);
    if (!match) return null;
    if (match.status !== "idle") return observe(match, sessionId);
    // The join stopped before a bot was requested. A leftover plan would block the room.
    const externalId = String(match.id);
    await this.deleteRecording(externalId, signal);
    return {
      externalId,
      sessionId,
      occurredAt: match.updated_at,
      status: "failed" as const,
      error: "join" as const,
    };
  }

  async get(externalId: string, signal: AbortSignal) {
    const current = await this.meeting(externalId, signal);
    return current && observe(current);
  }

  async leave(externalId: string, signal: AbortSignal) {
    const found = await this.meeting(externalId, signal);
    // Vexa stops bots by room, so no other session may claim this one between the check and the stop.
    return this.config.withRoom(roomKey(found?.native_meeting_id ?? ""), signal, (held) =>
      this.stop(externalId, held),
    );
  }

  private async stop(externalId: string, signal: AbortSignal) {
    const current = await this.meeting(externalId, signal);
    if (!current) return { externalId, occurredAt: new Date(), status: "ended" as const };
    // A finished meeting must not stop a later one on the same link.
    if (current.status === "completed" || current.status === "failed") return observe(current);
    const room = encodeURIComponent(current.native_meeting_id ?? "");
    const response = await this.call(`bots/${current.platform}/${room}`, signal, "DELETE");
    cancelResponseBody(response);
    if (!response.ok) {
      throw new Error(`Meeting provider could not remove participant (HTTP ${response.status})`);
    }
    return undefined;
  }

  /** Vexa transcribes during the call, so the finished meeting is also its own transcript. */
  async requestTranscript(recordingId: string, signal: AbortSignal) {
    return { id: recordingId, ready: await this.transcriptReady(recordingId, signal) };
  }

  async transcriptReady(transcriptId: string, signal: AbortSignal) {
    return Boolean((await this.get(transcriptId, signal))?.recordingId);
  }

  async downloadTranscript(transcriptId: string, signal: AbortSignal): Promise<MeetingTurn[]> {
    const { start_time, segments } = await this.read(
      await this.call(`transcripts/by-id/${id.parse(transcriptId)}`, signal),
      transcript,
      signal,
      MAX_TRANSCRIPT_BYTES,
    );
    // Vexa also lists chat messages, our own notice included, and unconfirmed drafts.
    const spoken = segments.filter(
      ({ text, source, completed }) => text.trim() && source !== "chat" && completed !== false,
    );
    const startedAt = (start_time ?? spoken[0]?.absolute_start_time)?.getTime() ?? 0;
    return spoken
      .map(({ speaker, text, absolute_start_time }) => ({
        speaker: (speaker?.trim() || "Unknown speaker").slice(0, 256),
        startMs: Math.max(0, (absolute_start_time?.getTime() ?? startedAt) - startedAt),
        text: text.trim().slice(0, 32_000),
      }))
      .sort((a, b) => a.startMs - b.startMs);
  }

  async deleteRecording(recordingId: string, signal: AbortSignal) {
    const response = await this.call(`meetings/${id.parse(recordingId)}`, signal, "DELETE");
    cancelResponseBody(response);
    if (!response.ok && response.status !== 404) {
      throw new Error(`Meeting provider could not remove recording (HTTP ${response.status})`);
    }
  }

  verifyWebhook(body: string, headers: Headers) {
    if (!verifyVexaSignature(this.config.webhookSecret, body, headers)) return "invalid";
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch (error) {
      if (error instanceof SyntaxError) return "invalid";
      throw error;
    }
    // Some events, such as meeting.status_change, do not identify the meeting.
    const decoded = event.safeParse(json);
    return decoded.success ? observe(decoded.data.data.meeting) : "ignored";
  }

  /** Creates a labeled plan without a link. No bot exists yet, so any failure is a rejection. */
  private async plan(sessionId: string, signal: AbortSignal) {
    try {
      const plan = await this.read(
        await this.call("meetings", signal, "POST", { auto_join: false }),
        meeting,
        signal,
      );
      const metadata = { meetingSessionId: sessionId };
      await this.read(
        await this.call(`meetings/${plan.id}/annotate`, signal, "POST", { metadata }),
        meeting,
        signal,
      );
      return String(plan.id);
    } catch (error) {
      const rejected = new MeetingJoinRejected();
      rejected.cause = error;
      throw rejected;
    }
  }

  /** Only a client error proves no bot was created; `find` settles anything else. */
  private async accepted(response: Response, plan: string, signal: AbortSignal) {
    if (response.ok) return response;
    cancelResponseBody(response);
    if (response.status >= 500)
      throw new Error(`Meeting provider returned HTTP ${response.status}`);
    await this.deleteRecording(plan, signal);
    throw new MeetingJoinRejected(
      response.status === 429
        ? (parseRetryAfter(response.headers.get("retry-after")) ?? 30_000)
        : undefined,
    );
  }

  private async meeting(externalId: string, signal: AbortSignal) {
    const response = await this.call(`meetings/${id.parse(externalId)}`, signal);
    if (response.status === 404) {
      cancelResponseBody(response);
      return null;
    }
    return this.read(response, meeting, signal);
  }

  private call(path: string, signal: AbortSignal, method = "GET", body?: unknown) {
    return (this.config.fetch ?? fetch)(new URL(path, this.config.baseUrl), {
      method,
      headers: {
        "X-API-Key": this.config.apiKey,
        Accept: "application/json",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      signal,
      redirect: "error",
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  private async read<T>(
    response: Response,
    schema: z.ZodType<T>,
    signal: AbortSignal,
    maxBytes = 2 * 1024 * 1024,
  ) {
    if (!response.ok) {
      cancelResponseBody(response);
      throw new Error(`Meeting provider returned HTTP ${response.status}`);
    }
    const parsed = schema.safeParse(
      await readBoundedJsonResponse<unknown>(response, maxBytes, signal),
    );
    if (!parsed.success) throw new Error("Meeting provider returned an unexpected response");
    return parsed.data;
  }
}

function observe(
  value: Meeting,
  sessionId = value.data?.metadata?.meetingSessionId,
): MeetingObservation {
  const externalId = String(value.id);
  return { externalId, sessionId, occurredAt: value.updated_at, ...statusFor(value, externalId) };
}

function statusFor(
  { status, data }: Meeting,
  recordingId: string,
): Pick<MeetingObservation, "status" | "error" | "recordingId"> {
  switch (status) {
    case "queued":
    case "requested":
    case "joining":
      return { status: "joining" };
    case "awaiting_admission":
    case "needs_help":
      return { status: "waiting" };
    case "active":
    case "stopping":
      return { status: "joined" };
    case "completed":
      // Vexa left because it could not post the notice, and captured nothing.
      if (data?.reason === "chat_notice_not_posted") return { status: "failed", error: "join" };
      return { status: "processing", recordingId };
    case "failed":
      // A bot lost during the call still leaves what it had transcribed.
      if (data?.failure_stage === "active") return { status: "processing", recordingId };
      if (data?.completion_reason === "stopped") return { status: "ended" };
      return {
        status: "failed",
        error: data?.completion_reason?.startsWith("awaiting_admission") ? "admission" : "join",
      };
    default:
      return {};
  }
}

/** Our link key and Vexa's room ID differ only by a leading slash and case. */
function roomKey(room: string) {
  return room.replace(/^\//, "").toLowerCase();
}

function verifyVexaSignature(secret: string, body: string, headers: Headers) {
  const timestamp = headers.get("x-webhook-timestamp");
  const signature = headers.get("x-webhook-signature");
  if (!signature || !timestamp || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(Date.now() - Number(timestamp) * 1000) > SIGNATURE_TOLERANCE_MS) return false;
  const expected = Buffer.from(
    `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`,
  );
  const candidate = Buffer.from(signature);
  return candidate.length === expected.length && timingSafeEqual(expected, candidate);
}
