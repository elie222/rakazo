/** WebSocket path for in-app live speech-to-speech voice sessions. */
export const VOICE_LIVE_WS_PATH = "/api/voice/live";

/** Mono 16-bit signed little-endian PCM sample rate exchanged over `VOICE_LIVE_WS_PATH`. */
export const VOICE_LIVE_SAMPLE_RATE = 24_000;

/** Builds the authenticated WebSocket URL for an in-app live voice call. */
export function buildLiveVoiceWsUrl(params: {
  baseUrl: string;
  botId: string;
  callId: string;
  spaceId?: string | null;
  language?: string;
  screen?: boolean;
}): string {
  const base = params.baseUrl.replace(/\/+$/, "");
  const wsBase = base.startsWith("https://")
    ? `wss://${base.slice("https://".length)}`
    : base.startsWith("http://")
      ? `ws://${base.slice("http://".length)}`
      : base;
  const url = new URL(`${wsBase}${VOICE_LIVE_WS_PATH}`);
  url.searchParams.set("botId", params.botId);
  url.searchParams.set("callId", params.callId);
  if (params.spaceId) url.searchParams.set("spaceId", params.spaceId);
  if (params.language) url.searchParams.set("language", params.language);
  if (params.screen) url.searchParams.set("screen", "1");
  return url.toString();
}

export type LiveScreenTarget = {
  app: string;
  deviceId: string;
  selection?: string;
  liveGrant: string;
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
  | { type: "text_accepted"; text: string }
  | { type: "approval"; action?: ScreenApproval }
  | { type: "highlight"; label: string; window?: string }
  /** Live session is ready to receive and play audio; `paced` audio cannot be played faster. */
  | { type: "ready"; callId: string; provider: string; screen?: boolean; paced?: boolean }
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
