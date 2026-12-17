import type { VoiceProvider, VoiceUsage } from "@rakazo/adapter-kit";
import type { VoiceCatalogEntry } from "@rakazo/contracts";

export interface VoiceProviderOptions {
  /** The caller's decision that this connection may reach a private address. */
  allowPrivateEndpoint?: boolean;
  /** Only supplied for an operator's explicitly configured live connection. */
  realtimeModel?: string;
}

/** Shared connection fields accepted by deployment speech and provider validation. */
export interface VoiceConnectionFields {
  plaintext: string;
  baseUrl?: string;
  sttBaseUrl?: string;
  sttApiKey?: string;
  ttsModel?: string;
  sttModel?: string;
  realtimeModel?: string;
}

/** One voice provider: everything the factory, the catalog Settings reads, and tests read about it. */
export interface VoiceProviderDefinition {
  /** What Settings shows and what the connection form needs; the id is the registry key. */
  catalog: Omit<VoiceCatalogEntry, "id">;
  /** Whether this server can run it at all; without it the id is unknown here. */
  available?(): boolean;
  /** Whether Settings offers it, beyond being available. */
  listed?(options: VoiceProviderOptions): boolean;
  /** The connection can route synthesis and recognition to operator-specified servers. */
  customEndpoints?: boolean;
  /** The deployment can opt its own server into the Realtime protocol. */
  customRealtime?: boolean;
  /** True when changing the speech model changes which voices are available. */
  modelScopedVoices?: boolean;
  /** Reuse dispatch credential validation before advertising a deployment connection. */
  validateConnection?(connection: VoiceConnectionFields, options: VoiceProviderOptions): void;
  /** A fixed synthesis model when the endpoint has no model selector. */
  synthesisModel?: string;
  /** Per-second reservation and missing-usage estimate for the default live model. */
  liveRate?: { model: string; microsPerUnit: number; source: string; version: string };
  /** A fixed recognition model when the deployment supports one model. */
  transcriptionModel?: string;
  /** An explicit endpoint used by this credential instead of the provider's default. */
  endpoint?(credential: string, operation: "synthesize" | "transcribe"): string | undefined;
  /** The unit this transcription model reliably reports and a deployment policy can price. */
  transcriptionUsageUnit?(model: string): VoiceUsage["unit"] | undefined;
  create(options: VoiceProviderOptions): VoiceProvider;
}
