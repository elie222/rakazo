import { voiceCallModelProvider } from "@rakazo/adapters";
import type { Actor, RpcInput } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  findDefaultVoiceCredential,
  lockSpaceSettings,
  newestVoiceCredentialOrder,
  Prisma,
  selectVoicePreference,
  voicePreferenceTarget,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { VoiceDeps } from "./voice.js";
import { includedVoice, toVoiceStatus } from "./voice.js";
import { voiceCredentialDetails } from "./voice-model-connection.js";

export async function selectVoice(
  deps: VoiceDeps,
  actor: Actor,
  input: RpcInput<"voice/setVoice">,
) {
  const allowance = input.scope === "account" ? includedVoice(deps, actor, input.scope) : undefined;
  const included =
    "useIncluded" in input
      ? await allowance
      : await bestEffort("check included voice allowance", allowance);
  if ("useIncluded" in input && !included?.synthesize) {
    throw new ClientError("BAD_REQUEST", "Included voice is unavailable.");
  }
  const selected = await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        await lockSpaceSettings(tx, actor);
        if ("useIncluded" in input) {
          await tx.userVoicePreference.updateMany({
            where: { userId: actor.userId, isDefault: true },
            data: { isDefault: false },
          });
          return null;
        }
        const target = await voicePreferenceTarget(tx, actor, input.scope);
        const found = input.provider
          ? await tx.userVoiceCredential.findFirst({
              where: { userId: actor.userId, provider: input.provider },
              orderBy: newestVoiceCredentialOrder,
            })
          : await findDefaultVoiceCredential(tx, actor, target.scope);
        if (!found) {
          throw new ClientError("BAD_REQUEST", "Connect a voice provider first.");
        }
        // Picking a voice also makes its provider the one speak/transcribe use.
        const saved = await selectVoicePreference(tx, target, found.id, input.voiceId);
        return {
          provider: found.provider,
          secretId: found.secretId,
          voiceId: input.voiceId,
          realtimeModel: saved.realtimeModel,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  const [detail] =
    selected && voiceCallModelProvider(selected.provider, selected.realtimeModel)
      ? await voiceCredentialDetails(deps, actor, [selected]).catch(() => [undefined])
      : [];
  const realtimeOnly = Boolean(detail && "realtimeOnly" in detail && detail.realtimeOnly);
  return toVoiceStatus(
    selected && realtimeOnly ? { ...selected, realtimeOnly: true } : selected,
    included,
  );
}
