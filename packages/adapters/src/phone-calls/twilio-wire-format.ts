import type {
  PhoneCallObservation,
  PhoneJoinStep,
  PhoneMediaCodec,
  PhoneMediaEvent,
} from "@rakazo/adapter-kit";
import { z } from "zod";

/**
 * The Twilio wire format: status callback fields and Media Streams messages. The Twilio provider
 * speaks it, and the emulator speaks it too so tests drive the same socket.
 */

const STATUSES: Record<string, PhoneCallObservation["status"]> = {
  queued: "ringing",
  initiated: "ringing",
  ringing: "ringing",
  "in-progress": "answered",
  completed: "completed",
  busy: "busy",
  "no-answer": "no_answer",
  failed: "failed",
  canceled: "canceled",
};
export function observation(
  externalId: string | null,
  status: string | null,
  duration?: string | null,
): PhoneCallObservation | undefined {
  const mapped = status ? STATUSES[status] : undefined;
  if (!externalId || !mapped) return undefined;
  const seconds = duration ? Number(duration) : Number.NaN;
  return {
    externalId,
    status: mapped,
    ...(Number.isSafeInteger(seconds) && seconds >= 0 && { durationSeconds: seconds }),
  };
}

/** Reads Twilio's status callback form fields. Callers verify the signature first. */
export function statusCallbackObservation(params: URLSearchParams) {
  return (
    observation(params.get("CallSid"), params.get("CallStatus"), params.get("CallDuration")) ??
    ("ignored" as const)
  );
}

/** The dial result carries DialCallStatus and a key press Digits; the first fetch has neither. */
export function joinStep(params: URLSearchParams): PhoneJoinStep {
  const dialed = params.get("DialCallStatus");
  if (dialed) return dialed === "failed" ? "unreachable" : "finished";
  return params.get("Digits") === "1" ? "accepted" : "answered";
}

const streamMessage = z.discriminatedUnion("event", [
  z.object({
    event: z.literal("start"),
    start: z.object({
      streamSid: z.string(),
      callSid: z.string(),
      customParameters: z.record(z.string(), z.string()).optional(),
    }),
  }),
  z.object({
    event: z.literal("media"),
    media: z.object({ payload: z.string(), track: z.string().optional() }),
  }),
  z.object({ event: z.literal("dtmf"), dtmf: z.object({ digit: z.string() }) }),
  z.object({ event: z.literal("mark"), mark: z.object({ name: z.string() }) }),
  z.object({ event: z.literal("stop") }),
]);

/** Twilio Media Streams messages. */
export const twilioMediaCodec: PhoneMediaCodec = {
  parse(message): PhoneMediaEvent | undefined {
    let json: unknown;
    try {
      json = JSON.parse(message);
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
    const parsed = streamMessage.safeParse(json);
    if (!parsed.success) return undefined;
    const value = parsed.data;
    switch (value.event) {
      case "start":
        return {
          type: "start",
          streamId: value.start.streamSid,
          callExternalId: value.start.callSid,
          parameters: value.start.customParameters ?? {},
        };
      case "media":
        return value.media.track === undefined || value.media.track === "inbound"
          ? { type: "audio", payload: value.media.payload }
          : undefined;
      case "dtmf":
        return { type: "keys", digits: value.dtmf.digit };
      case "mark":
        return { type: "playback", id: value.mark.name };
      case "stop":
        return { type: "stop" };
    }
  },
  audio: (streamSid, payload) => JSON.stringify({ event: "media", streamSid, media: { payload } }),
  mark: (streamSid, name) => JSON.stringify({ event: "mark", streamSid, mark: { name } }),
  clear: (streamSid) => JSON.stringify({ event: "clear", streamSid }),
  keys: (streamSid, digits) => JSON.stringify({ event: "dtmf", streamSid, dtmf: { digits } }),
};
