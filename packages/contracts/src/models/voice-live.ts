/** WebSocket path for in-app live speech-to-speech voice sessions. */
export const VOICE_LIVE_WS_PATH = "/api/voice/live";

/** Where a signed-in phone gets the credential its watch opens live calls with, and nothing else. */
export const VOICE_LIVE_WATCH_PATH = "/api/voice/live/watch";

/** Sent as the bearer of `VOICE_LIVE_WS_PATH`; the Space it was issued for is part of it. */
export interface WatchCallCredential {
  credential: string;
  expiresAt: string;
}

/** Mono 16-bit signed little-endian PCM sample rate exchanged over `VOICE_LIVE_WS_PATH`. */
export const VOICE_LIVE_SAMPLE_RATE = 24_000;

/** Each side of a call that can be taken back says at least this often that it is there. */
export const LIVE_VOICE_ALIVE_EVERY_MS = 500;
/**
 * The server drops the caller's audio beyond this much at once and this much a second, in Base64.
 * Speech at `VOICE_LIVE_SAMPLE_RATE` takes 64 KB a second.
 */
export const LIVE_VOICE_UPLOAD_BURST_BYTES = 256 * 1024;
export const LIVE_VOICE_UPLOAD_BYTES_PER_SECOND = 128 * 1024;
/** A longer pause of the model is given as this long: after it, a player starts anew. */
export const LIVE_VOICE_LONGEST_PAUSE_MS = 1_000;
/** A side that heard nothing for this long takes the connection for lost. */
export const LIVE_VOICE_SILENT_MS = 2_000;
/**
 * Closes a socket the client gave up on, while it goes on with the call on another one. Codes
 * 1000 and 1001 end the call, as does `end`; after any other the server waits for the client.
 */
export const LIVE_VOICE_LOST_CLOSE_CODE = 4_000;

/**
 * What a client does with a call it can lose and take back: `offer` starts one, and `return`
 * takes one back with a `return` message. A client that says neither loses the call with its
 * connection.
 */
export type LiveVoiceResume = "offer" | "return";

/** The players that report each gap they leave in the model's speech with a `gap` message. */
export const LIVE_VOICE_PLAYERS = ["ios", "watch"] as const;
export type LiveVoicePlayer = (typeof LIVE_VOICE_PLAYERS)[number];

/** Builds the authenticated WebSocket URL for an in-app live voice call. */
export function buildLiveVoiceWsUrl(params: {
  baseUrl: string;
  botId?: string;
  callId: string;
  spaceId?: string | null;
  language?: string;
  screen?: boolean;
  resume?: LiveVoiceResume;
  player?: LiveVoicePlayer;
}): string {
  const base = params.baseUrl.replace(/\/+$/, "");
  const wsBase = base.startsWith("https://")
    ? `wss://${base.slice("https://".length)}`
    : base.startsWith("http://")
      ? `ws://${base.slice("http://".length)}`
      : base;
  const url = new URL(`${wsBase}${VOICE_LIVE_WS_PATH}`);
  if (params.botId) url.searchParams.set("botId", params.botId);
  url.searchParams.set("callId", params.callId);
  if (params.spaceId) url.searchParams.set("spaceId", params.spaceId);
  if (params.language) url.searchParams.set("language", params.language);
  if (params.screen) url.searchParams.set("screen", "1");
  if (params.resume) url.searchParams.set("resume", params.resume);
  if (params.player) url.searchParams.set("player", params.player);
  return url.toString();
}

export type LiveScreenTarget = {
  app: string;
  deviceId: string;
  selection?: string;
  liveGrant: string;
  alternateApp?: string;
};

export type ScreenApproval = { switchApp?: boolean; id: string; control: string; value?: string };
export type LiveVoiceClientMessage =
  /** Playback is ready even when the caller has muted the microphone. */
  | { type: "playback_ready" }
  /**
   * The caller heard nothing for `ms` in the middle of the model's speech. For `lateMs` of it there
   * was nothing to play; the rest is the player's own wait, so that the next chunk can be late too.
   */
  | { type: "gap"; ms: number; lateMs: number }
  | { type: "decision"; id: string; allow: boolean }
  | { type: "screen"; target: LiveScreenTarget }
  | { type: "recognizing"; turn: number }
  | { type: "text"; text: string; turn?: number }
  /**
   * Base64 PCM16 little-endian mono at `VOICE_LIVE_SAMPLE_RATE`. A client that can take its call
   * back numbers the chunks from 1 and keeps each until the server confirms it.
   */
  | { type: "audio"; payload: string; seq?: number }
  /** Sent every `LIVE_VOICE_ALIVE_EVERY_MS`; `received` is the last `seq` that arrived. */
  | { type: "alive"; received: number }
  /**
   * The first message on a `return` connection; `received` is the last `seq` that arrived before.
   * Every audio chunk the server has not confirmed follows at once, then `alive` to say that this
   * was all, then live audio.
   */
  | { type: "return"; token: string; received: number }
  /** Caller ended the live session cleanly. */
  | { type: "end" };

/** What the call's screen and speaker get. */
export type LiveVoiceCallMessage =
  | { type: "active_app"; name: string }
  | { type: "text_accepted"; text: string }
  | { type: "approval"; action?: ScreenApproval }
  | { type: "highlight"; label: string; window?: string }
  /**
   * Base64 PCM16 little-endian mono at `VOICE_LIVE_SAMPLE_RATE`. `pauseMs` is there when the
   * server held this chunk back and left out so much silence before it, so that much of the wait
   * was the speaker's pause and not a late network. It is `LIVE_VOICE_LONGEST_PAUSE_MS` at most.
   */
  | { type: "audio"; payload: string; pauseMs?: number }
  /** Caller began speaking; flush queued playback audio immediately. */
  | { type: "speech_started" }
  /** Ephemeral text replaced by later previews or a finished utterance. */
  | { type: "caption"; speaker: "user" | "bot"; text: string }
  /** A finished spoken utterance from either side. */
  | { type: "transcript"; speaker: "user" | "bot"; text: string }
  /** Live state transition (e.g., while delegating a tool call to the bot). */
  | { type: "phase"; phase: "listening" | "thinking" | "speaking" }
  /** Where the call ends because its credits allow no more; none clears an earlier one. */
  | { type: "time_limit"; endsAt?: string };

export type LiveVoiceServerMessage =
  /** Asks a call about the screen for its target, before it is ready. */
  | { type: "select_screen" }
  /**
   * Live session is ready to receive and play audio. `resume` is there when the client offered
   * it: the secret that takes this call back, and how long the server waits for that.
   */
  | {
      type: "ready";
      callId: string;
      provider: string;
      screen?: boolean;
      resume?: { token: string; holdMs: number };
    }
  /** Numbered from 1 for a client that can take its call back; a number can be missing. */
  | (LiveVoiceCallMessage & { seq?: number })
  /** Sent every `LIVE_VOICE_ALIVE_EVERY_MS`; `received` is the last audio chunk that arrived. */
  | { type: "alive"; received: number }
  /** The call goes on over this connection; what the client missed follows. */
  | { type: "returned"; received: number }
  /** The live session closed; `error` is set on unexpected failure. */
  | { type: "closed"; error?: string; farewell?: string };
