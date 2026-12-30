import type { BotAvatarSet } from "@rakazo/contracts";
import type { CallExchange } from "@rakazo/core";
import type { ApiRequestContext } from "../api/api";
import type { MobileLiveVoiceHost } from "./live-voice-client";

export type CallPhase = "listening" | "thinking" | "speaking";

export type CallState = {
  startedAt: number;
  botId: string;
  botName: string;
  botColor: string;
  botAvatarSet?: BotAvatarSet;
  phase: CallPhase;
  muted: boolean;
  /** The connection is lost and the live call is being taken back. */
  reconnecting?: boolean;
  /** Where the call ends because its credits allow no more. */
  endsAt?: string;
  transcriptOpen: boolean;
  caption: string;
  heard: string;
  exchanges: CallExchange[];
};

// A burst of audio chunks can repeat "speaking" faster than React can render.
export function callStateChanged(state: CallState, patch: Partial<CallState>): boolean {
  const keys = Object.keys(patch) as (keyof CallState)[];
  return keys.some((key) => !Object.is(state[key], patch[key]));
}

/** The bot a caller asked to be put through to, and how to ring it once this call hangs up. */
export type CallSwitch = { name: string; ring: () => void };

/** What a call starts from. */
export type CallStart = {
  botId: string;
  botName: string;
  botColor?: string;
  botAvatarSet?: BotAvatarSet;
  /**
   * Whether the voice provider can turn audio into text; a speak-only provider is fine as long as
   * the device recognises speech itself.
   */
  transcribe?: boolean;
  /** The whole call listens and speaks with the phone's own voice. */
  deviceOnly?: boolean;
  /** True when the configured voice provider supports bidirectional realtime speech-to-speech. */
  realtime?: boolean;
  /** A live call that cannot start ends: going on turn by turn would use another account's credit. */
  realtimeOnly?: boolean;
  autoLanguage?: boolean;
  /** `callAutoLanguageChoices()` before `autoLanguage` was read: a choice saved since wins. */
  autoLanguageChoices?: number;
  /** Spoken as the call connects, before the caller's first turn. */
  greeting?: string;
  answered?: {
    muted?: boolean;
    callId: string;
    /** Told once whether the call went on from there, or never started. */
    settle?: (started: boolean) => void;
    audioReady?: MobileLiveVoiceHost["audioReady"];
  };
  requestContext?: ApiRequestContext;
  /** Called with each finished turn; a target means the caller asked for that bot instead. */
  switchBot?: (text: string) => CallSwitch | undefined;
  /** The session the caller's setup began in; no call starts once it has changed. */
  session?: number;
  /** The chat the call was placed from; a turn after the bot moves this person elsewhere ends it. */
  threadId?: string;
};
