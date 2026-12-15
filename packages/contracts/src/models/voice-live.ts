/** WebSocket path for in-app live speech-to-speech voice sessions. */
export const VOICE_LIVE_WS_PATH = "/api/voice/live";

/** Mono 16-bit signed little-endian PCM sample rate exchanged over `VOICE_LIVE_WS_PATH`. */
export const VOICE_LIVE_SAMPLE_RATE = 24_000;

export type LiveScreenTarget = {
  app: string;
  deviceId: string;
  selection?: string;
  imageGrant?: string;
  alternateApp?: string;
};

export type ScreenApproval = { id: string; control: string; value?: string };
export type LiveVoiceClientMessage =
  | { type: "decision"; id: string; allow: boolean }
  | { type: "screen"; target: LiveScreenTarget }
  | { type: "text"; text: string }
  /** Base64 PCM16 little-endian mono at `VOICE_LIVE_SAMPLE_RATE`. */
  | { type: "audio"; payload: string }
  /** Caller ended the live session cleanly. */
  | { type: "end" };

export type LiveVoiceServerMessage =
  | { type: "select_screen" }
  | { type: "approval"; action?: ScreenApproval }
  | { type: "highlight"; label: string; window?: string }
  /** Live session is ready to receive and play audio. */
  | { type: "ready"; callId: string; provider: string; screen?: boolean }
  /** Base64 PCM16 little-endian mono at `VOICE_LIVE_SAMPLE_RATE`. */
  | { type: "audio"; payload: string }
  /** Caller began speaking; flush queued playback audio immediately. */
  | { type: "speech_started" }
  /** A finished spoken utterance from either side. */
  | { type: "transcript"; speaker: "user" | "bot"; text: string }
  /** Live state transition (e.g., while delegating a tool call to the bot). */
  | { type: "phase"; phase: "listening" | "thinking" | "speaking" }
  /** The live session closed; `error` is set on unexpected failure. */
  | { type: "closed"; error?: string; farewell?: string };
