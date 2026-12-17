import { voiceCatalogEntry } from "@rakazo/adapters";
import type { Actor, SettingsScope } from "@rakazo/contracts";
import { remainingSpeechAllowance, voicePreferenceTarget } from "@rakazo/db";
import { deploymentCallPrice } from "../voice/deployment-config.js";
import type { VoiceDeps } from "./voice.js";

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
  const live = deploymentCallPrice(deployment);
  return {
    deployment,
    live: Boolean(live && affords(live.maxRequestMicros)),
    synthesize: affords(deployment.pricing.synthesize.maxRequestMicros),
    transcribe:
      Boolean(voiceCatalogEntry(deployment.provider)?.transcribe) &&
      affords(deployment.pricing.transcribe.maxRequestMicros),
  };
}
