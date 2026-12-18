import {
  defaultLiveRate,
  isModelConnectionVoiceSecret,
  isSpeechModelId,
  isVoiceProviderId,
  voiceCatalogEntry,
  voiceDeploymentConnectionSupported,
  voiceDeploymentModelSupported,
  voiceTranscriptionUsageUnit,
} from "@rakazo/adapters";
import { MIN_VOICE_API_KEY_LENGTH } from "@rakazo/contracts";
import { z } from "zod";

export const MAX_DEPLOYMENT_LIVE_SECONDS = 600;

const price = z
  .object({
    model: z.string().trim().min(1),
    unit: z.enum(["characters", "seconds", "tokens"]),
    microsPerUnit: z.number().nonnegative().finite(),
    // A bounded reservation, retained when a provider does not return usage.
    maxRequestMicros: z.number().int().positive().safe(),
    source: z.string().url(),
    version: z.string().min(1),
  })
  .strict();

const httpEndpoint = z.url({ protocol: /^https?$/ });

const livePrice = price.extend({
  unit: z.literal("seconds"),
  model: z.string().trim().refine(isSpeechModelId),
});

const liveFallback = z
  .object({
    provider: z.string().min(1),
    connection: z.object({ plaintext: z.string().trim().min(MIN_VOICE_API_KEY_LENGTH) }).strict(),
    voiceId: z.string().trim().min(1),
    pricing: livePrice,
  })
  .strict();

const deploymentVoiceSchema = z
  .object({
    provider: z.string().min(1),
    connection: z
      .object({
        plaintext: z.string().trim().min(1),
        baseUrl: httpEndpoint.optional(),
        sttBaseUrl: httpEndpoint.optional(),
        sttApiKey: z.string().optional(),
        ttsModel: z.string().trim().min(1).optional(),
        sttModel: z.string().trim().min(1).optional(),
        streaming: z.literal(true).optional(),
        realtimeModel: z.string().trim().refine(isSpeechModelId).optional(),
      })
      .strict(),
    voiceId: z.string().min(1),
    liveFallbacks: z.array(liveFallback).optional(),
    allowUnmeteredUsage: z.boolean().optional(),
    pricing: z
      .object({ synthesize: price, transcribe: price, live: livePrice.optional() })
      .strict(),
  })
  .strict();

export type DeploymentVoice = z.infer<typeof deploymentVoiceSchema>;

export function deploymentCallPrice(deployment: DeploymentVoice) {
  return deployment.connection.streaming ? deployment.pricing.transcribe : deployment.pricing.live;
}

/** Use the same capability and metering check for status, dispatch and live fallbacks. */
export function deploymentSupportsRealtime(deployment: DeploymentVoice): boolean {
  return (
    deployment.allowUnmeteredUsage === true &&
    (deployment.connection.streaming
      ? deployment.pricing.transcribe.unit === "seconds"
      : Boolean(deployment.pricing.live) &&
        Boolean(
          deployment.connection.realtimeModel || voiceCatalogEntry(deployment.provider)?.realtime,
        ))
  );
}

/** Applies deployment allowance and realtime policy to a default voice status. */
export function deploymentVoiceStatus<
  T extends { ready: boolean; transcribe: boolean; realtime?: boolean },
>(
  status: T,
  included: {
    deployment: DeploymentVoice;
    synthesize: boolean;
    transcribe: boolean;
    live: boolean;
  },
): T {
  return {
    ...status,
    ...(included.deployment.liveFallbacks?.length ? { liveFallbacks: true } : {}),
    ready: status.ready && included.synthesize,
    transcribe: status.transcribe && included.transcribe,
    realtime:
      included.live &&
      included.synthesize &&
      included.transcribe &&
      deploymentSupportsRealtime(included.deployment),
  };
}

/** Deliberately omit validation details: they can contain secret input values. */
export function deploymentVoiceFromEnv(
  value: string | undefined,
  allowPrivateEndpoint = false,
): DeploymentVoice | undefined {
  if (!value) return undefined;
  try {
    const config = deploymentVoiceSchema.parse(JSON.parse(value));
    const rate = defaultLiveRate(config.provider);
    const live = config.pricing.live;
    if (
      live &&
      (live.model !== (config.connection.realtimeModel ?? rate?.model) ||
        live.microsPerUnit > live.maxRequestMicros)
    )
      throw new Error("Invalid live price");
    if (!live && rate && !config.connection.realtimeModel && config.allowUnmeteredUsage) {
      config.pricing.live = {
        ...rate,
        unit: "seconds",
        maxRequestMicros: Math.ceil(rate.microsPerUnit * MAX_DEPLOYMENT_LIVE_SECONDS),
      };
    }
    // Older custom servers had no separate live price. Keep recorded speech usable
    // until their operator supplies one, without guessing a live rate.
    const needsLivePrice =
      config.connection.realtimeModel &&
      !live &&
      config.allowUnmeteredUsage &&
      config.pricing.transcribe.unit === "seconds";
    const connection = {
      ...config.connection,
      ttsModel: config.pricing.synthesize.model,
      sttModel: config.pricing.transcribe.model,
    };
    if (
      !isVoiceProviderId(config.provider) ||
      !voiceDeploymentConnectionSupported(config.provider, connection, { allowPrivateEndpoint }) ||
      (connection.realtimeModel && !needsLivePrice && !deploymentSupportsRealtime(config)) ||
      (connection.streaming &&
        (!deploymentSupportsRealtime(config) ||
          config.pricing.synthesize.unit !== "characters" ||
          config.liveFallbacks?.length)) ||
      !voiceDeploymentModelSupported(config.provider, config.pricing.synthesize.model) ||
      !voiceDeploymentModelSupported(
        config.provider,
        config.pricing.transcribe.model,
        "transcribe",
      ) ||
      (config.connection.ttsModel &&
        config.connection.ttsModel !== config.pricing.synthesize.model) ||
      (config.connection.sttModel && config.connection.sttModel !== config.pricing.transcribe.model)
    ) {
      throw new Error("Invalid deployment speech configuration");
    }
    if (config.liveFallbacks?.length) {
      if (!needsLivePrice && !deploymentSupportsRealtime(config))
        throw new Error("Live fallbacks require live voice");
      const seen = new Set<string>([config.provider]);
      for (const { provider, connection, pricing } of config.liveFallbacks) {
        if (
          seen.has(provider) ||
          !isVoiceProviderId(provider) ||
          !voiceCatalogEntry(provider)?.realtime ||
          !voiceDeploymentConnectionSupported(provider, connection) ||
          isModelConnectionVoiceSecret(connection.plaintext) ||
          pricing.microsPerUnit > pricing.maxRequestMicros
        )
          throw new Error("Invalid live fallback");
        seen.add(provider);
      }
    }
    const { synthesize, transcribe } = config.pricing;
    const reported = voiceTranscriptionUsageUnit(config.provider, transcribe.model);
    if (
      (reported !== undefined && reported !== transcribe.unit) ||
      ((synthesize.unit !== "characters" || reported === undefined || reported === "tokens") &&
        config.allowUnmeteredUsage !== true)
    ) {
      throw new Error("Invalid deployment speech metering policy");
    }
    return {
      ...config,
      connection,
    };
  } catch {
    throw new Error("Invalid DEPLOYMENT_VOICE connection or pricing policy");
  }
}
