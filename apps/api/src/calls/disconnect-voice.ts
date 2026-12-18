import { ORPCError } from "@orpc/server";
import { OPENAI_COMPATIBLE_VOICE_PROVIDER_ID } from "@rakazo/adapters";
import type { Actor, RpcInput } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { deleteUnreferencedCredentialSecret, Prisma, withTransactionRetry } from "@rakazo/db";
import type { VoiceDeps } from "./voice.js";

export async function disconnectVoiceCredential(
  deps: VoiceDeps,
  actor: Actor,
  input: RpcInput<"voice/disconnect">,
): Promise<{ ok: true }> {
  const provider = input.provider.trim();
  if (!provider) {
    throw new ORPCError("BAD_REQUEST", { message: "Unknown voice provider." });
  }
  const where = { userId: actor.userId, provider };
  if (provider === OPENAI_COMPATIBLE_VOICE_PROVIDER_ID && !input.forgetCredentialId) {
    await deps.prisma.userVoiceCredential.updateMany({ where, data: { disconnected: true } });
    return { ok: true };
  }
  await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const existing = await tx.userVoiceCredential.findMany({
          where: input.forgetCredentialId ? { ...where, id: input.forgetCredentialId } : where,
        });
        if (input.forgetCredentialId && existing.some((row) => !row.disconnected)) {
          throw new ClientError("BAD_REQUEST", "Disconnect this voice server first.");
        }
        if (existing.length === 0) return;
        const ids = existing.map((row) => row.id);
        const removed = { userId: actor.userId, credentialId: { in: ids } };
        await tx.userVoicePreference.deleteMany({ where: removed });
        await tx.spaceVoicePreference.deleteMany({ where: removed });
        await tx.userVoiceCredential.deleteMany({
          where: { userId: actor.userId, id: { in: ids } },
        });
        for (const row of existing) {
          await deleteUnreferencedCredentialSecret(tx, {
            credentialKind: "voice",
            credentialId: row.id,
            secretId: row.secretId,
          });
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  return { ok: true as const };
}
