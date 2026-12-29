import { ORPCError } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import {
  deleteUnreferencedCredentialSecret,
  newestVoiceCredentialOrder,
  Prisma,
  runAsSystemInTransaction,
  saveVoicePreference,
  withTransactionRetry,
} from "@rakazo/db";
import type { VoiceDeps } from "./voice.js";

const newestVoicePreferenceOrder = [
  { updatedAt: "desc" as const },
  { credentialId: "desc" as const },
];

export async function disconnectVoiceCredential(
  deps: VoiceDeps,
  actor: Actor,
  input: { provider: string },
): Promise<{ ok: true }> {
  const provider = input.provider.trim();
  if (!provider) {
    throw new ORPCError("BAD_REQUEST", { message: "Unknown voice provider." });
  }
  await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const existing = await tx.userVoiceCredential.findMany({
          where: { userId: actor.userId, provider },
        });
        if (existing.length === 0) return;
        const ids = existing.map((row) => row.id);
        const removed = { userId: actor.userId, credentialId: { in: ids } };
        const removedAccountDefault = await tx.userVoicePreference.findFirst({
          where: { ...removed, isDefault: true },
          select: { credentialId: true },
        });
        const affectedSpaceIds = await runAsSystemInTransaction(
          tx,
          "find Space overrides whose default voice provider is being disconnected",
          async () => {
            const rows = await tx.spaceVoicePreference.findMany({
              where: { ...removed, isDefault: true },
              select: { spaceId: true },
            });
            await tx.spaceVoicePreference.deleteMany({ where: removed });
            return [...new Set(rows.map((row) => row.spaceId))];
          },
        );
        await tx.userVoicePreference.deleteMany({ where: removed });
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
        if (!removedAccountDefault && affectedSpaceIds.length === 0) return;
        const fallbackCredential = await tx.userVoiceCredential.findFirst({
          where: { userId: actor.userId },
          orderBy: newestVoiceCredentialOrder,
          select: { id: true },
        });
        if (!fallbackCredential) return;
        if (removedAccountDefault) {
          const nextAccountPreference = await tx.userVoicePreference.findFirst({
            where: { userId: actor.userId },
            orderBy: newestVoicePreferenceOrder,
            select: { credentialId: true },
          });
          await saveVoicePreference(
            tx,
            { userId: actor.userId, spaceId: actor.spaceId, scope: "account" },
            nextAccountPreference?.credentialId ?? fallbackCredential.id,
            { isDefault: true },
          );
        }
        if (affectedSpaceIds.length > 0) {
          await runAsSystemInTransaction(
            tx,
            "promote a remaining voice provider in affected Space overrides",
            async () => {
              for (const spaceId of affectedSpaceIds) {
                const nextSpacePreference = await tx.spaceVoicePreference.findFirst({
                  where: { userId: actor.userId, spaceId },
                  orderBy: newestVoicePreferenceOrder,
                  select: { credentialId: true },
                });
                await saveVoicePreference(
                  tx,
                  { userId: actor.userId, spaceId, scope: "space" },
                  nextSpacePreference?.credentialId ?? fallbackCredential.id,
                  { isDefault: true },
                );
              }
            },
          );
        }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  return { ok: true as const };
}
