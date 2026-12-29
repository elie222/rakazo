import type { BotAvatarSet, MessageBlock } from "@rakazo/contracts";
import type { CallExchange } from "@rakazo/core";

/** `ringing` until the call picks up; the rest describe the conversation. */
type CallPhase = "ringing" | "listening" | "thinking" | "speaking";

export interface CallApproval {
  messageId: string;
  runId: string;
  block: Extract<MessageBlock, { kind: "ask" }>;
}

export interface CallState {
  botId: string;
  botName: string;
  botColor: string;
  botAvatarSet?: BotAvatarSet;
  /** When the call picked up; null while it is still ringing. */
  connectedAt: number | null;
  phase: CallPhase;
  /** The connection is lost and the call is being taken back. */
  reconnecting?: boolean;
  /** Where the call ends because its credits allow no more. */
  endsAt?: string;
  muted: boolean;
  /** The caller was heard while the call still connected. */
  microphoneReady?: boolean;
  microphoneError?: string;
  /** The call window is tucked away; the call keeps running. */
  minimized: boolean;
  transcriptOpen: boolean;
  approval?: CallApproval;
  caption: string;
  heard: string;
  exchanges: CallExchange[];
}

export interface StartCallOptions {
  botId: string;
  botName: string;
  botColor?: string;
  botAvatarSet?: BotAvatarSet;
  transcribe?: boolean;
  /** True when the configured voice provider supports bidirectional realtime speech-to-speech. */
  realtime?: boolean;
  liveFallbacks?: boolean;
  /** A live call that cannot start ends: going on turn by turn would use another account's credit. */
  realtimeOnly?: boolean;
  deviceVoice?: SpeechSynthesisVoice;
  autoLanguage?: boolean;
  /** The bot called and the user picked up: no ringing, and the bot speaks first. */
  answered?: {
    callId: string;
    opening: string;
    /** Told once whether the call went on from there, or never started. */
    settle?: (started: boolean) => void;
  };
  /** The chat the call was placed from; a turn after the bot moves this person elsewhere ends it. */
  threadId?: string;
  /** The Space of that chat; unset takes the one selected now. Another tab's switch never moves it. */
  spaceId?: string | null;
}

/** A call as it starts, before it picks up. */
export function ringingCall(call: StartCallOptions): CallState {
  return {
    botId: call.botId,
    botName: call.botName,
    botColor: call.botColor ?? "",
    botAvatarSet: call.botAvatarSet,
    connectedAt: null,
    phase: "ringing",
    muted: false,
    minimized: false,
    transcriptOpen: false,
    caption: "",
    heard: "",
    exchanges: [],
  };
}
