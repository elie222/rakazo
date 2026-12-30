import type { VoiceUsage } from "@rakazo/adapter-kit";
import { VoiceAccountError } from "@rakazo/adapter-kit";
import { VoiceProviderRefusedError } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { admitSpeech, settleSpeech } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { VoiceDeps } from "../calls/voice.js";
import type { DeploymentVoice } from "./deployment-config.js";
import { requireDeploymentVoiceConsent } from "./deployment-consent.js";

type SpeechRequest =
  | { operation: "synthesize"; text: string; signal?: AbortSignal }
  | { operation: "transcribe" };

export const TRANSCRIBE: SpeechRequest = { operation: "transcribe" };

/** The provider turned the request down, so it charged nothing for it. */
export function speechRefused(error: unknown): boolean {
  return (
    (error instanceof ClientError && error.code === "VOICE_RATE_LIMITED") ||
    error instanceof VoiceAccountError ||
    error instanceof VoiceProviderRefusedError
  );
}

export async function withSpeechCost<T extends { usage?: VoiceUsage; providerRequestId?: string }>(
  deps: Pick<VoiceDeps, "prisma" | "env">,
  actor: Pick<Actor, "userId" | "spaceId"> & { callId?: string },
  target: { deployment: boolean; cred: { provider: string } },
  request: SpeechRequest,
  work: () => Promise<T>,
): Promise<T> {
  const { operation } = request;
  const policy = target.deployment ? deps.env?.deploymentVoice : undefined;
  if (!policy) return work();
  await requireDeploymentVoiceConsent(deps.prisma, actor, policy, operation);
  if (request.operation === "synthesize") request.signal?.throwIfAborted();
  const id = await admitSpeech(
    deps.prisma,
    actor,
    target.cred.provider,
    operation,
    policy.pricing[operation],
  );
  // If the request fails or is interrupted, pending evidence and its hold survive unless the
  // provider refused it. Retrying audio automatically could charge twice.
  let result: T;
  try {
    result = await work();
  } catch (error) {
    if (speechRefused(error)) {
      const { model, unit } = policy.pricing[operation];
      await bestEffort(
        "Release refused operator speech",
        settleSpeech(deps.prisma, id, { model, unit, units: 0 }),
      );
    }
    throw error;
  }
  // Intent is already durable. Losing the result would invite another paid request.
  const settled = await bestEffort(
    "Settle completed operator speech",
    settleSpeech(
      deps.prisma,
      id,
      measuredUsage(policy.pricing, request, result.usage),
      result.providerRequestId,
    ).then(() => true),
  );
  if (!settled)
    getLogger().error("Operator speech settlement requires reconciliation", {
      speechCostId: id,
      provider: target.cred.provider,
      operation,
      providerRequestId: result.providerRequestId,
    });
  return result;
}

/** Every character-priced provider bills the text it is sent, so the server counts it once for all. */
function measuredUsage(
  pricing: DeploymentVoice["pricing"],
  request: SpeechRequest,
  reported: VoiceUsage | undefined,
): VoiceUsage | undefined {
  if (request.operation !== "synthesize" || pricing.synthesize.unit !== "characters")
    return reported;
  return {
    model: pricing.synthesize.model,
    unit: "characters",
    units: Array.from(request.text).length,
  };
}
