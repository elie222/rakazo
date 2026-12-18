import { readJsonObjectWithin, readResponseWithin } from "../primitives/response-bytes.js";

/** How long a client waits for `/api/voice/*` to answer. */
export const VOICE_RESPONSE_TIMEOUT_MS = 70_000;
/** The most a transcription response may be; a transcript is far smaller. */
export const MAX_TRANSCRIPTION_RESPONSE_BYTES = 64 * 1024;
/**
 * The most synthesized audio a server sends and a client reads. A 2,000-character utterance stays
 * far below this, even at high MP3 bitrates.
 */
export const MAX_VOICE_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_VOICE_ERROR_BYTES = 64 * 1024;
const VOICE_TOO_LARGE = "Voice response is too large.";

export type VoiceErrorBody = { error?: string; code?: string };

export function readVoiceAudio(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  return readResponseWithin(response, {
    maxBytes: MAX_VOICE_AUDIO_BYTES,
    tooLargeMessage: VOICE_TOO_LARGE,
    signal,
  });
}

/** The `{ error, code }` body of a failed voice response; any other body reads as `{}`. */
export function readVoiceError(response: Response, signal: AbortSignal): Promise<VoiceErrorBody> {
  return readJsonObjectWithin<VoiceErrorBody>(response, {
    maxBytes: MAX_VOICE_ERROR_BYTES,
    tooLargeMessage: VOICE_TOO_LARGE,
    signal,
  });
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
