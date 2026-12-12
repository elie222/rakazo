import { createHash } from "node:crypto";
import { voiceCatalogEntry as catalogEntry } from "@rakazo/adapters";
import type { Actor, SettingsScope, VoiceStatus } from "@rakazo/contracts";
import {
  findDefaultVoiceCredential,
  remainingSpeechAllowance,
  voicePreferenceTarget,
} from "@rakazo/db";
import type { VoiceDeps } from "./voice.js";

function preferenceKey(actor: Actor, scope: SettingsScope | undefined, connection: unknown) {
  return createHash("sha256")
    .update(JSON.stringify([actor.userId, actor.spaceId, scope ?? "effective", connection]))
    .digest("hex");
}

export function toVoiceStatus(cred: { provider: string; voiceId: string } | null): VoiceStatus {
  const entry = cred ? catalogEntry(cred.provider) : undefined;
  return {
    configured: Boolean(cred),
    ready: Boolean(cred?.voiceId),
    transcribe: Boolean(entry?.transcribe && cred),
    provider: cred?.provider ?? null,
    ...(entry?.conversationModel ? { conversationModel: entry.conversationModel } : {}),
    voiceId: cred?.voiceId ?? "",
  };
}

/** Status must not decrypt a user's saved connection just to advertise capabilities. */
export async function effectiveVoiceStatus(deps: VoiceDeps, actor: Actor, scope?: SettingsScope) {
  scope = (await voicePreferenceTarget(deps.prisma, actor, scope)).scope;
  const cred = await findDefaultVoiceCredential(deps.prisma, actor, scope);
  if (cred) {
    const status = toVoiceStatus(cred);
    return {
      ...status,
      ...(status.conversationModel
        ? {
            conversationKey: preferenceKey(actor, scope, [
              cred.id,
              cred.secretId,
              cred.updatedAt,
              status.conversationModel,
            ]),
          }
        : {}),
    };
  }
  const included = await includedVoice(deps, actor, scope);
  if (!included || (!included.synthesize && !included.transcribe && !included.conversation))
    return toVoiceStatus(null);
  const status = toVoiceStatus({
    provider: included.deployment.provider,
    voiceId: included.deployment.voiceId,
  });
  return {
    ...status,
    conversationModel: included.conversation
      ? included.deployment.pricing.conversation?.model
      : undefined,
    ...(included.conversation
      ? { conversationKey: preferenceKey(actor, scope, included.deployment) }
      : {}),
    ready: status.ready && included.synthesize,
    transcribe: status.transcribe && included.transcribe,
  };
}

/** A configured service is available while the organization's plan has speech allowance left. */
export async function includedVoice(
  deps: VoiceDeps,
  actor: Pick<Actor, "userId" | "spaceId">,
  scope?: SettingsScope,
) {
  const deployment = deps.env?.deploymentVoice;
  if (!deployment) return undefined;
  const target = await voicePreferenceTarget(deps.prisma, actor, scope);
  if (target.scope !== "account") return undefined;
  const remaining = await remainingSpeechAllowance(deps.prisma, actor.spaceId);
  const affords = (micros: number) => remaining === null || remaining >= BigInt(micros);
  return {
    deployment,
    conversation: Boolean(
      deployment.pricing.conversation && affords(deployment.pricing.conversation.maxRequestMicros),
    ),
    synthesize: affords(deployment.pricing.synthesize.maxRequestMicros),
    transcribe:
      Boolean(catalogEntry(deployment.provider)?.transcribe) &&
      affords(deployment.pricing.transcribe.maxRequestMicros),
  };
}
