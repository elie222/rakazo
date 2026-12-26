import type { NotificationProvider, SecretStore } from "@rakazo/adapter-kit";
import { daysUntilSignInExpiry } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { routineHomeThreadId } from "../routines/routine-thread.js";
import { expiringModelSignInAt } from "./model-connect.js";
import { readModelCredential } from "./model-credential-read.js";
import type { ModelProviderDefinition } from "./model-provider-registry.js";
import { modelProviders } from "./model-provider-registry.js";
import { parseModelSecret } from "./model-secret.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Only notify accounts that ran something recently or keep an active routine. */
const ACTIVE_USAGE_WINDOW_MS = 14 * DAY_MS;
/** Stop warning ancient logins well past their fixed lifetime. */
const STALE_PAST_EXPIRY_MS = 2 * DAY_MS;
const BATCH_LIMIT = 100;

type ExpiringSignInNoticeDeps = {
  prisma: PrismaClient;
  secretStore: Pick<SecretStore, "load">;
  events: Pick<ThreadEvents, "publishChatAlert">;
  notifications?: NotificationProvider;
  now?: () => number;
};

type CandidateRow = {
  id: string;
  userId: string;
  provider: string;
  secretId: string;
  ciphertext: string;
  createdAt: Date;
};

function expiringSignInProviders(): Array<{
  provider: string;
  name: string;
  lifetimeMs: number;
  warnBeforeMs: number;
}> {
  return Object.entries(modelProviders as Record<string, ModelProviderDefinition>).flatMap(
    ([provider, definition]) => {
      const lifetimeMs = definition.signIn?.lifetimeMs;
      const warnBeforeMs = definition.signIn?.warnBeforeMs;
      if (!lifetimeMs || !warnBeforeMs) return [];
      return [
        {
          provider,
          name: definition.subscriptionName ?? definition.displayName ?? provider,
          lifetimeMs,
          warnBeforeMs,
        },
      ];
    },
  );
}

function expiryPhrase(days: number): string {
  if (days <= 0) return "ends today";
  if (days === 1) return "ends tomorrow";
  return `ends in ${days} days`;
}

function activeRoutineForUser(prisma: PrismaClient, userId: string) {
  return prisma.routine.findFirst({
    where: { userId, active: true, bot: { archivedAt: null } },
    orderBy: { updatedAt: "desc" },
    select: {
      spaceId: true,
      botId: true,
      threadId: true,
      userId: true,
      memberUserId: true,
    },
  });
}

function recentRunForUser(prisma: PrismaClient, userId: string, recentCutoff: Date) {
  return prisma.run.findFirst({
    where: { userId, status: "completed", createdAt: { gte: recentCutoff } },
    orderBy: { createdAt: "desc" },
    select: { spaceId: true, botId: true, threadId: true },
  });
}

/**
 * Periodic sweep that alerts active users once per sign-in before a fixed-lifetime
 * subscription sign-in expires, so unattended routines do not break without warning.
 */
export function notifyExpiringModelSignIns(
  deps: ExpiringSignInNoticeDeps,
): (signal?: AbortSignal) => Promise<void> {
  const providers = expiringSignInProviders();
  return async (signal?: AbortSignal) => {
    if (
      providers.length === 0 ||
      (!deps.notifications && !deps.events.publishChatAlert) ||
      typeof deps.prisma.$queryRaw !== "function"
    )
      return;
    const now = deps.now?.() ?? Date.now();
    const recentCutoff = new Date(now - ACTIVE_USAGE_WINDOW_MS);

    for (const { provider, name, lifetimeMs, warnBeforeMs } of providers) {
      if (signal?.aborted) return;
      const warnCutoff = new Date(now - (lifetimeMs - warnBeforeMs));
      const staleCutoff = new Date(now - lifetimeMs - STALE_PAST_EXPIRY_MS);
      let cursor: { createdAt: Date; id: string } | undefined;

      for (;;) {
        if (signal?.aborted) return;
        const candidates = await runAsSystem("find expiring model sign-ins", () =>
          cursor
            ? deps.prisma.$queryRaw<CandidateRow[]>`
                SELECT c.id, c."userId", c.provider, c."secretId", s.ciphertext, s."createdAt"
                FROM user_model_credentials c
                INNER JOIN secrets s ON s.id = c."secretId"
                WHERE c.provider = ${provider}
                  AND s."modelDisplay" IS NULL
                  AND c."signInExpiryNotifiedSecretId" IS DISTINCT FROM c."secretId"
                  AND s."createdAt" <= ${warnCutoff}
                  AND s."createdAt" >= ${staleCutoff}
                  AND (s."createdAt", c.id) > (${cursor.createdAt}, ${cursor.id})
                ORDER BY s."createdAt" ASC, c.id ASC
                LIMIT ${BATCH_LIMIT}
              `
            : deps.prisma.$queryRaw<CandidateRow[]>`
                SELECT c.id, c."userId", c.provider, c."secretId", s.ciphertext, s."createdAt"
                FROM user_model_credentials c
                INNER JOIN secrets s ON s.id = c."secretId"
                WHERE c.provider = ${provider}
                  AND s."modelDisplay" IS NULL
                  AND c."signInExpiryNotifiedSecretId" IS DISTINCT FROM c."secretId"
                  AND s."createdAt" <= ${warnCutoff}
                  AND s."createdAt" >= ${staleCutoff}
                ORDER BY s."createdAt" ASC, c.id ASC
                LIMIT ${BATCH_LIMIT}
              `,
        );

        for (const row of candidates) {
          if (signal?.aborted) return;
          const routine = await runAsSystem("find active routine for sign-in notice", () =>
            activeRoutineForUser(deps.prisma, row.userId),
          );
          const recentRun = () =>
            runAsSystem("find recent run for sign-in notice", () =>
              recentRunForUser(deps.prisma, row.userId, recentCutoff),
            );
          let target = routine ? null : await recentRun();
          if (!routine && !target) continue;

          let expiresAt: string | undefined;
          try {
            const plaintext = await readModelCredential(
              deps.secretStore,
              row.ciphertext,
              row.secretId,
              "sign_in_expiry",
            );
            const parsed = parseModelSecret(plaintext);
            expiresAt = expiringModelSignInAt(row.provider, parsed, row.createdAt, now);
          } catch {
            continue;
          }
          if (!expiresAt) continue;

          // Resolving a private routine can create a thread. Only do it for a due notice.
          if (routine) {
            const threadId = await runAsSystem("find sign-in notice thread", () =>
              routineHomeThreadId(deps.prisma, routine, routine.botId),
            );
            target = threadId
              ? { spaceId: routine.spaceId, botId: routine.botId, threadId }
              : await recentRun();
          }
          if (!target) continue;

          // Atomic claim across replicas so each sign-in notifies at most once.
          const claimed = await runAsSystem("claim expiring model sign-in notice", () =>
            deps.prisma.userModelCredential.updateMany({
              where: {
                id: row.id,
                secretId: row.secretId,
                OR: [
                  { signInExpiryNotifiedSecretId: null },
                  { signInExpiryNotifiedSecretId: { not: row.secretId } },
                ],
              },
              data: { signInExpiryNotifiedSecretId: row.secretId },
            }),
          );
          if (claimed.count === 0) continue;

          const days = daysUntilSignInExpiry(expiresAt, now);
          const title = `${name} sign-in ending soon`;
          const body = `Your ${name} sign-in ${expiryPhrase(days)}. Sign in again in Settings → Models so your bots and routines keep working.`;
          const alertPublishedAt = deps.events.publishChatAlert
            ? bestEffort(
                "publish expiring model sign-in alert",
                deps.events
                  .publishChatAlert(row.userId, {
                    kind: "failure",
                    title,
                    body,
                    spaceId: target.spaceId,
                    botId: target.botId,
                    threadId: target.threadId,
                  })
                  .then(() => new Date()),
              ).then((at) => at ?? null)
            : Promise.resolve(null);

          let pushDelivered = false;
          if (deps.notifications) {
            try {
              await deps.notifications.send(
                {
                  kind: "failure",
                  title,
                  body,
                  botId: target.botId,
                  threadId: target.threadId,
                  alertPublishedAt,
                },
                {
                  operationId: "model-sign-in-expiry-notice",
                  traceId: `sign-in-expiry-${row.id}`,
                  spaceId: target.spaceId,
                  userId: row.userId,
                  signal: signal ?? new AbortController().signal,
                },
              );
              pushDelivered = true;
            } catch (error) {
              getLogger().warn("expiring model sign-in notification failed", { error });
            }
          }
          // Release the claim only when neither channel delivered, so retries never repeat a sent alert.
          const liveDelivered = (await alertPublishedAt) !== null;
          if (!pushDelivered && !liveDelivered) {
            await bestEffort(
              "release expiring model sign-in notice claim",
              runAsSystem("release expiring model sign-in notice claim", () =>
                deps.prisma.userModelCredential.updateMany({
                  where: { id: row.id, signInExpiryNotifiedSecretId: row.secretId },
                  data: { signInExpiryNotifiedSecretId: null },
                }),
              ),
            );
          }
        }

        if (candidates.length < BATCH_LIMIT) break;
        const last = candidates.at(-1);
        if (!last) break;
        cursor = { createdAt: last.createdAt, id: last.id };
      }
    }
  };
}
