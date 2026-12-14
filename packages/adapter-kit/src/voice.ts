import type { VoiceAccountErrorCode } from "@autobots/contracts";

export interface VoiceInfo {
  id: string;
  label: string;
  description?: string;
}

export interface VoiceModelInfo {
  id: string;
  label: string;
}

/** Provider evidence only; no transcript, audio or credentials. */
export interface VoiceUsage {
  model: string;
  unit: "characters" | "seconds" | "tokens";
  units: number;
  inputTokens?: number;
  outputTokens?: number;
  inputAudioTokens?: number;
  inputTextTokens?: number;
}

export interface SpeechClip {
  providerRequestId?: string;
  usage?: VoiceUsage;
  bytes: Uint8Array;
  mimeType: "audio/mpeg" | "audio/wav" | "audio/ogg";
  /** The voice actually used, when the provider substituted one for the requested voice. */
  voiceId?: string;
}

export interface VoiceCapabilities {
  catalog: boolean;
  synthesize: boolean;
  transcribe: boolean;
  /** The provider can filter its listed voices by language. */
  languages?: boolean;
}

export interface VoiceVerifyResult {
  ok: boolean;
  message?: string;
  /** Set when the provider refused the account, as a request with the key would be. */
  code?: VoiceAccountErrorCode;
}

export interface VoiceSynthesizeRequest {
  text: string;
  voiceId: string;
  apiKey: string;
  /**
   * Connection speech model, for providers whose catalog entry sets `speechModel`. Without
   * one, each adapter uses its own default.
   */
  model?: string;
  signal?: AbortSignal;
}

export interface VoiceTranscribeRequest {
  model?: string;
  audio: Uint8Array;
  mimeType: string;
  apiKey: string;
  /**
   * Language of the recording, as a BCP-47 tag or an ISO 639-1 code. Providers treat it
   * as a hint: Fish Audio guesses when it is missing, and a wrong guess turns speech in
   * one language into lookalike words of another.
   */
  language?: string;
  signal?: AbortSignal;
}
