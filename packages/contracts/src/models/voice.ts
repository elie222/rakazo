import * as z from "zod";
import { Id } from "../ids.js";

export const MAX_TRANSCRIPTION_VOCABULARY_LENGTH = 500;
export const MIN_VOICE_API_KEY_LENGTH = 8;

export const VoiceCatalogEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  transcribe: z.boolean(),
  /** The connection can be used for speech without sending it recordings. */
  optionalTranscription: z.boolean().optional(),
  /** The connection accepts vocabulary hints for transcription. */
  transcriptionVocabulary: z.boolean().optional(),
  keyless: z.boolean().optional(),
  /** The person supplies the speech server address. */
  serverEndpoint: z.boolean().optional(),
  /** The connection takes an optional speech model id that overrides the provider default. */
  speechModel: z.boolean().optional(),
  /**
   * The account's model connection to this provider can authenticate voice, so the key is
   * optional. Set only for an account that has one.
   */
  modelConnection: z.boolean().optional(),
  /** The provider authenticates only with a Models connection or sign-in, never an API key. */
  modelConnectionOnly: z.boolean().optional(),
  /** The account's model connections to this provider that voice can use instead of a key. */
  modelConnections: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
  /** Compatible model servers available for speech, with live calls off by default. */
  speechConnections: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
  /**
   * The Models sign-in button text for this provider, when voice can use a sign-in and the
   * account has no model connection to it yet. Signing in adds one.
   */
  modelSignIn: z.string().optional(),
  /** The provider can list its voices for one language, so the picker may offer a filter. */
  languages: z.boolean().optional(),
  /** The provider distinguishes provider-standard voices from community uploads and can filter to standard ones. */
  standardVoices: z.boolean().optional(),
  /** The provider lists its speech models, so the model field can suggest them. */
  speechModels: z.boolean().optional(),
  /** The speech model used when the connection leaves the override blank. */
  defaultSpeechModel: z.string().optional(),
  /** A voice id can be typed, because a model's voices may be missing from its listing. */
  freeformVoice: z.boolean().optional(),
  /** The provider can look up a single voice by id, so Settings can verify a pasted voice id. */
  voiceLookup: z.boolean().optional(),
  /** The provider supports low-latency bidirectional live speech-to-speech sessions. */
  realtime: z.boolean().optional(),
  /** Live calls require an explicit model and permission to send audio to the saved server. */
  optionalRealtime: z.boolean().optional(),
  /** The provider only supports live calls (no standalone speech synthesis or voice samples). */
  realtimeOnly: z.boolean().optional(),
  /** Suggested live call models, the default one first. Any valid model id may also be saved. */
  realtimeModels: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        /** Calls on this model use the account's Models connection to this provider, never the key. */
        modelProvider: z.string().optional(),
      }),
    )
    .optional(),
});
export type VoiceCatalogEntry = z.infer<typeof VoiceCatalogEntrySchema>;

export const VoiceInfoSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  author: z.string().optional(),
  standard: z.boolean().optional(),
});
export type VoiceInfo = z.infer<typeof VoiceInfoSchema>;

export const VoiceModelInfoSchema = z.object({
  id: z.string(),
  label: z.string(),
});
export type VoiceModelInfo = z.infer<typeof VoiceModelInfoSchema>;

export const VoiceCredentialSchema = z.object({
  id: Id,
  provider: z.string(),
  providerName: z.string().optional(),
  /** False when the connection authenticates with the account's model connection instead. */
  hasKey: z.boolean(),
  /** The model connection a connection without a key uses, when it names one. */
  modelCredentialId: z.string().optional(),
  isDefault: z.boolean(),
  voiceId: z.string(),
  /** Fish speech-model override. Empty uses the deployment default. */
  speechModel: z.string(),
  /** A live call model from the catalog's `realtimeModels`; absent for the provider's default. */
  realtimeModel: z.string().optional(),
  transcribe: z.boolean(),
  /** Self-hosted server base URL and model ids (never the key). Empty for hosted providers. */
  endpoint: z.string().default(""),
  /** A separate self-hosted transcription server; empty when `endpoint` transcribes. */
  sttEndpoint: z.string().default(""),
  ttsModel: z.string().default(""),
  sttModel: z.string().default(""),
  transcriptionVocabulary: z.string().optional(),
});
export type VoiceCredential = z.infer<typeof VoiceCredentialSchema>;

export const VoiceStatusSchema = z.object({
  configured: z.boolean(),
  included: z.enum(["active", "available"]).optional(),
  ready: z.boolean(),
  /** False when the provider only holds live calls, so it cannot read a reply aloud. */
  synthesize: z.boolean().optional(),
  transcribe: z.boolean(),
  /** True when the configured provider supports native live speech-to-speech sessions. */
  realtime: z.boolean().optional(),
  liveFallbacks: z.boolean().optional(),
  /**
   * Live calls run on a connection of their own, so one that cannot go live ends instead of
   * going on turn by turn at the expense of this provider's key.
   */
  realtimeOnly: z.boolean().optional(),
  provider: z.string().nullable(),
  voiceId: z.string(),
});
export type VoiceStatus = z.infer<typeof VoiceStatusSchema>;
