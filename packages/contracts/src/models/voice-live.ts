/** WebSocket path for in-app live speech-to-speech voice sessions. */
export const VOICE_LIVE_WS_PATH = "/api/voice/live";

/** Mono 16-bit signed little-endian PCM sample rate exchanged over `VOICE_LIVE_WS_PATH`. */
export const VOICE_LIVE_SAMPLE_RATE = 24_000;

export type LiveVoiceClientMessage =
  /** Base64 PCM16 little-endian mono at `VOICE_LIVE_SAMPLE_RATE`. */
  | { type: "audio"; payload: string }
  /** Caller ended the live session cleanly. */
  | { type: "end" };

export type LiveVoiceServerMessage =
  /** Live session is ready to receive and play audio. */
  | { type: "ready"; callId: string; provider: string }
  /** Base64 PCM16 little-endian mono at `VOICE_LIVE_SAMPLE_RATE`. */
  | { type: "audio"; payload: string }
  /** Caller began speaking; flush queued playback audio immediately. */
  | { type: "speech_started" }
  /** A finished spoken utterance from either side. */
  | { type: "transcript"; speaker: "user" | "bot"; text: string }
  /** Live state transition (e.g., while delegating a tool call to the bot). */
  | { type: "phase"; phase: "listening" | "thinking" | "speaking" }
  /** The live session closed; `error` is set on unexpected failure. */
  | { type: "closed"; accessRefused?: boolean; error?: string; farewell?: string };
