import type { VoiceAccountErrorCode } from "@rakazo/contracts";
import type { AdapterContext, AdapterDescriptor } from "./types.js";

export interface VoiceListOptions {
  language?: string;
  model?: string;
  realtimeModel?: string;
  confirmedOnly?: boolean;
  realtime?: boolean;
}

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
export interface LiveVoiceUsage {
  model: string;
  estimatedMicros: number;
  inputAudioTokens: number;
  inputTextTokens: number;
  inputImageTokens: number;
  cachedTokens: number;
  outputAudioTokens: number;
  outputTextTokens: number;
  transcriptionMicros: number;
}

export interface VoiceUsage {
  live?: LiveVoiceUsage;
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
  /** The provider can hold a live speech-to-speech session; see `openRealtimeSession`. */
  realtime?: boolean;
}

/** A function the realtime model may call during a session. */
export interface RealtimeVoiceTool {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
}

/** Wire audio format for a realtime session: G.711 μ-law 8 kHz (phone lines) or PCM16 24 kHz (in-app). */
export type RealtimeAudioFormat = "pcmu_8k" | "pcm16_24k";

export type RealtimeVoiceEvent =
  /** Base64 audio in the session's `audioFormat` to play. */
  | { type: "audio"; payload: string; itemId?: string }
  /** The far end started talking: stop playing what is queued. */
  | { type: "speech_started"; audioStartMs?: number; itemId?: string }
  | { type: "speech_partial"; delta: string }
  /** The recognizer is quiet and has delivered every committed turn, including silence. */
  | { type: "transcription_idle" }
  /**
   * Sent by a session that `delegates` whenever new words of the far end arrive, ahead of the
   * `transcript` they end up in. Unlike `speech_started` it leaves playback alone.
   */
  | { type: "party_speaking" }
  /**
   * A finished line of speech: the model's own (`agent`) or the far end's (`party`). `relayed`
   * marks the model reading out a result it was handed with `toolResult`.
   */
  | {
      type: "transcript";
      speaker: "agent" | "party";
      text: string;
      relayed?: boolean;
      itemId?: string;
      currentFinal?: boolean;
    }
  | {
      type: "tool_call";
      currentResponse?: boolean;
      /** Aborts if the provider withdraws this pending call. */
      signal?: AbortSignal;
      callId: string;
      name: string;
      arguments: string;
    }
  /**
   * The model handed the caller's latest words to the application, which answers with
   * `toolResult`. It follows the `transcript` of those words, when there were any.
   */
  | { type: "delegation"; callId: string }
  /**
   * The session ended; `error` says why when it was not closed on purpose, and `renewable` that a
   * new session, told what was said so far in `delegation.context`, can go on with the call.
   */
  | { type: "closed"; error?: string; renewable?: boolean };

export interface RealtimeVoiceSessionRequest {
  apiKey: string;
  /** Without one, the adapter uses its default realtime model. */
  model?: string;
  voiceId?: string;
  instructions: string;
  tools: RealtimeVoiceTool[];
  /** BCP-47 language the call is expected in, as a transcription hint. */
  language?: string;
  /** Audio format both ways; defaults to `pcmu_8k` for phone lines. */
  audioFormat?: RealtimeAudioFormat;
  /**
   * For a model that hands work over with `delegation` events and takes no `tools`; refused by
   * such a model when missing. `instructions` replaces the request's own, and `context` carries
   * per-call facts, such as the current time, outside that stable text.
   */
  delegation?: { instructions: string; context?: string };
  /** Replace the current display line. Previews never represent a completed utterance. */
  onCaption?: (speaker: "party" | "agent", text: string) => void;
  /** Called for each event, in order. */
  onEvent: (event: RealtimeVoiceEvent) => void;
  signal?: AbortSignal;
}

/** Recognition and synthesis only. No model instructions, conversation or tools cross this boundary. */
export interface StreamingVoiceRequest {
  apiKey: string;
  voiceId: string;
  language?: string;
  signal?: AbortSignal;
  onEvent(
    event:
      | Extract<RealtimeVoiceEvent, { type: "closed" | "speech_started" | "transcription_idle" }>
      | { type: "transcript"; speaker: "party"; text: string; itemId: string },
  ): void;
}

export interface StreamingVoiceSession {
  appendAudio(payload: string): boolean;
  /** Wait for each frame to be written before reading more of the utterance. */
  speak(
    text: string,
    signal: AbortSignal,
    writeAudio: (payload: string) => Promise<void>,
  ): Promise<void>;
  close(): Promise<void>;
}

export type InAppVoiceSession = RealtimeVoiceSession | StreamingVoiceSession;

/** A live speech-to-speech session with a realtime model. */
export interface RealtimeVoiceSession {
  /** Available after close when the provider reported priced turns. */
  liveUsage?(): LiveVoiceUsage | undefined;
  /** The model sends `delegation` events, and takes any number of results for each. */
  readonly delegates?: boolean;
  /** Base64 audio in the session's `audioFormat` from the caller. Returns false if dropped. */
  appendAudio(payload: string, boundedReplay?: boolean): boolean;
  /** Signal the end of caller audio and allow final transcription events before closing. */
  finishInput?(): Promise<void>;
  /** Stop the current reply before preparing a typed request. */
  interrupt?(): void;
  /** Add user input or untrusted context without elevating it to system instructions. */
  appendImage?(jpeg: string): void;
  /** True once the transport has queued the text and any requested reply. */
  appendText?(text: string, respond: boolean): boolean;
  /** Adds text the model reads as an instruction from its operator, then lets it reply. */
  instruct(text: string): void;
  /** Answers a `tool_call` or `delegation`; `respond` lets the model speak after reading it. */
  toolResult(callId: string, output: string, respond: boolean): void;
  /** Reports any unfinished `transcript` before it returns, then ends the session. */
  close(): Promise<void>;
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

export interface VoiceProvider {
  describe(): AdapterDescriptor<VoiceCapabilities>;
  verify(apiKey: string, context: AdapterContext): Promise<VoiceVerifyResult>;
  /**
   * Filter by language, speech model or live call model when the provider supports it.
   * `confirmedOnly` excludes suggested voices when the server cannot list its own.
   */
  listVoices(
    apiKey: string,
    context: AdapterContext,
    options?: VoiceListOptions,
  ): Promise<VoiceInfo[]>;
  /** The speech models the account can pick from, for providers that list them. */
  listModels?(apiKey: string, context: AdapterContext): Promise<VoiceModelInfo[]>;
  /** Look up one voice by id, for providers where users paste voice ids not in the listing. */
  lookupVoice?(apiKey: string, voiceId: string, context: AdapterContext): Promise<VoiceInfo>;
  synthesize(request: VoiceSynthesizeRequest, context: AdapterContext): Promise<SpeechClip>;
  transcribe?(
    request: VoiceTranscribeRequest,
    context: AdapterContext,
  ): Promise<{ text: string; usage?: VoiceUsage; providerRequestId?: string }>;
  /** Opens streaming recognition and synthesis for a call answered by the application's bot. */
  openStreamingSession?(
    request: StreamingVoiceRequest,
    context: AdapterContext,
  ): Promise<StreamingVoiceSession>;
  /** Opens a live speech-to-speech session, for providers whose capabilities set `realtime`. */
  openRealtimeSession?(
    request: RealtimeVoiceSessionRequest,
    context: AdapterContext,
  ): Promise<RealtimeVoiceSession>;
}
