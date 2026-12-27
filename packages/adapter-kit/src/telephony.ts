import type { AdapterDescriptor } from "./types.js";

/** Where a call's audio goes: a WebSocket URL on this deployment, plus values it echoes back. */
export interface PhoneStreamTarget {
  url: string;
  /** Returned unchanged in the stream's `start` event. Keep each under 400 characters. */
  parameters: Record<string, string>;
  /**
   * Spoken to the far end first. As the stream may be refused by then, for a newer ring, closing
   * it does not end the call for another minute.
   */
  say?: PhoneSpokenLine;
}

export interface PlacePhoneCallRequest {
  /** E.164 numbers. `from` must be a number this account owns. */
  from: string;
  to: string;
  stream: PhoneStreamTarget;
  /** Receives the provider's call status callbacks; see `verifyWebhook`. */
  statusUrl: string;
  /** The provider hangs up after this long connected, whatever the server does. */
  timeLimitSeconds: number;
  /** How long to let it ring before giving up as unanswered. */
  ringSeconds: number;
}

/** What a status callback says about a call. */
export interface PhoneCallObservation {
  externalId: string;
  status: "ringing" | "answered" | "completed" | "busy" | "no_answer" | "failed" | "canceled";
  durationSeconds?: number;
}

/**
 * Where a user being rung into a live call stands: picked up, pressed a key to join, done, or done
 * because the network could not reach the number.
 */
export type PhoneJoinStep = "answered" | "accepted" | "finished" | "unreachable";

/** Text the provider speaks itself, with the language tag of the voice to use. */
export interface PhoneSpokenLine {
  text: string;
  language: string;
}

/**
 * What happens next: ask for a key press, join them, end that leg, keep the far end on the line
 * until the call is redirected, or resume a stream.
 */
export type PhoneJoinReply =
  | { ask: PhoneSpokenLine }
  | "join"
  | "hang_up"
  | "wait"
  | PhoneStreamTarget;

/** One message from a call's media socket, in provider-neutral form. */
export type PhoneMediaEvent =
  | { type: "start"; streamId: string; callExternalId: string; parameters: Record<string, string> }
  /** Base64 G.711 μ-law at 8 kHz from the far end. */
  | { type: "audio"; payload: string }
  /** A key the far end pressed. */
  | { type: "keys"; digits: string }
  | { type: "playback"; id: string }
  | { type: "stop" };

/** Reads and writes the provider's media socket messages. */
export interface PhoneMediaCodec {
  parse(message: string): PhoneMediaEvent | undefined;
  /** Base64 G.711 μ-law at 8 kHz to play on the call. */
  audio(streamId: string, payload: string): string;
  /** Echoed after preceding audio plays or the queue is cleared. */
  mark(streamId: string, id: string): string;
  /** Drops audio queued for playback, so speech stops when the far end talks over it. */
  clear(streamId: string): string;
  /** Sends key presses (0-9, *, #) as tones on the call. */
  keys(streamId: string, digits: string): string;
}

/**
 * A deployment-wide phone network account. The deployment owns the numbers; each user who
 * places a call gets one of their own, bought when their first call is approved.
 */
export interface TelephonyProvider {
  describe(): AdapterDescriptor<{ offline?: boolean }>;
  /** Buys a voice number; calls to it fetch `voiceUrl`, which answers with `inboundResponse`. */
  buyNumber(
    input: { voiceUrl: string },
    signal: AbortSignal,
  ): Promise<{ externalId: string; number: string }>;
  releaseNumber(externalId: string, signal: AbortSignal): Promise<void>;
  placeCall(request: PlacePhoneCallRequest, signal: AbortSignal): Promise<{ externalId: string }>;
  /** Points a live call's audio at a new stream without hanging up, e.g. after a process stops. */
  redirectCall(externalId: string, stream: PhoneStreamTarget, signal: AbortSignal): Promise<void>;
  /**
   * Speaks `introduction` on a live call, then rings `to` while the far end waits. Each step is
   * posted to `stepUrl`, which answers with `joinResponse`. A refusal throws with the provider's
   * HTTP `status`; without one below 500 the phone may still ring.
   */
  ringUser(
    externalId: string,
    request: { from: string; to: string; introduction: PhoneSpokenLine; stepUrl: string },
    signal: AbortSignal,
  ): Promise<void>;
  /** Checks and reads a post to `stepUrl`; `url` is the full URL the provider was given. */
  readJoinStep(url: string, body: string, headers: Headers): PhoneJoinStep | "invalid";
  joinResponse(reply: PhoneJoinReply): { contentType: string; body: string };
  hangUp(externalId: string, signal: AbortSignal): Promise<void>;
  /** What a live call is doing now, or null once the provider no longer knows it. */
  getCall(externalId: string, signal: AbortSignal): Promise<PhoneCallObservation | null>;
  /** The response that answers a call to one of the numbers: a spoken message, then hang up. */
  inboundResponse(message: string): { contentType: string; body: string };
  /**
   * Checks a status callback. `url` is the full URL the provider was given, because some
   * providers sign it.
   */
  verifyWebhook(
    url: string,
    body: string,
    headers: Headers,
  ): PhoneCallObservation | "ignored" | "invalid";
  media: PhoneMediaCodec;
}
