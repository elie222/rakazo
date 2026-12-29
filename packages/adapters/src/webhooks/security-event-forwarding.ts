import type { PrismaClient } from "@rakazo/db";
import { createSecurityEventPruner, runAsSystem, securityEventRetentionDays } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { ForwardingWebhook } from "./audit-forwarding.js";
import { parseForwardingWebhook, postNdjson } from "./audit-forwarding.js";

const SETTLE_MS = 60_000;
const BATCH_SIZE = 500;
const MAX_BATCHES_PER_PASS = 10;
const MAX_BACKOFF_MS = 60 * 60_000;

/** Security events that belong to no organization audit log and are forwarded by default. */
export const UNAUDITED_SECURITY_EVENT_TYPES = [
  "auth.sign_in.failed",
  "auth.sign_up.failed",
  "egress.refused",
  "rate_limit.hit",
  "deployment.settings.changed",
] as const;

export interface SecurityEventForwardingConfig {
  retentionDays: number;
  webhook?: ForwardingWebhook;
}

export function securityEventForwardingConfig(
  env: NodeJS.ProcessEnv = process.env,
): SecurityEventForwardingConfig {
  const webhook = parseForwardingWebhook(
    env.SECURITY_EVENT_WEBHOOK_URL,
    env.SECURITY_EVENT_WEBHOOK_AUTHORIZATION,
    "SECURITY_EVENT_WEBHOOK_URL",
  );
  return {
    retentionDays: securityEventRetentionDays(env),
    ...(webhook ? { webhook } : {}),
  };
}

/** Prunes past retention and forwards unaudited security events, for the elected reconciler's tick. */
export function createSecurityEventReconciler(
  prisma: Pick<PrismaClient, "securityEvent" | "securityEventForwarding">,
  config: SecurityEventForwardingConfig,
  options: { fetch?: typeof fetch; now?: () => Date; intervalMs?: number } = {},
): () => Promise<void> {
  const prune = createSecurityEventPruner(prisma, config.retentionDays, options);
  const forward = config.webhook
    ? createSecurityEventForwarder(prisma, config.webhook, {
        fetch: options.fetch,
        now: options.now,
      })
    : undefined;
  return async () => {
    const results = await Promise.allSettled([prune(), forward?.()]);
    for (const result of results)
      if (result.status === "rejected")
        getLogger().error("security.event.reconcile_failed", result.reason);
  };
}

/**
 * Posts security events not already covered by an organization audit log oldest first as
 * JSON Lines, at least once: a receiver dedupes by `id`. A failed post keeps the cursor and
 * retries with exponential backoff.
 */
export function createSecurityEventForwarder(
  prisma: Pick<PrismaClient, "securityEvent" | "securityEventForwarding">,
  webhook: ForwardingWebhook,
  options: { fetch?: typeof fetch; now?: () => Date } = {},
): () => Promise<void> {
  const send = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  return () =>
    runAsSystem("forward security events", async () => {
      const at = now();
      const state = await prisma.securityEventForwarding.upsert({
        where: { id: "default" },
        create: { id: "default" },
        update: {},
      });
      if (state.nextAttemptAt && state.nextAttemptAt > at) return;
      let cursor =
        state.lastCreatedAt && state.lastEventId
          ? { createdAt: state.lastCreatedAt, id: state.lastEventId }
          : undefined;
      const settled = new Date(at.getTime() - SETTLE_MS);
      for (let batch = 0; batch < MAX_BATCHES_PER_PASS; batch++) {
        const rows = await prisma.securityEvent.findMany({
          where: {
            createdAt: { lt: settled },
            AND: [
              {
                OR: [{ spaceId: null }, { type: { in: [...UNAUDITED_SECURITY_EVENT_TYPES] } }],
              },
              ...(cursor
                ? [
                    {
                      OR: [
                        { createdAt: { gt: cursor.createdAt } },
                        { createdAt: cursor.createdAt, id: { gt: cursor.id } },
                      ],
                    },
                  ]
                : []),
            ],
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: BATCH_SIZE,
        });
        if (!rows.length) return;
        const failure = await postNdjson(
          send,
          webhook,
          rows.map((row) =>
            JSON.stringify({
              id: row.id,
              type: row.type,
              userId: row.userId,
              spaceId: row.spaceId,
              ip: row.ip,
              userAgent: row.userAgent,
              metadata: row.metadata,
              createdAt: row.createdAt.toISOString(),
            }),
          ),
        );
        if (failure) {
          const failures = state.failures + 1;
          await prisma.securityEventForwarding.update({
            where: { id: "default" },
            data: {
              failures,
              nextAttemptAt: new Date(
                now().getTime() + Math.min(30_000 * 2 ** (failures - 1), MAX_BACKOFF_MS),
              ),
            },
          });
          getLogger().warn("security.event.forward_failed", {
            "security.event.forward.failures": failures,
            "security.event.forward.reason": failure,
          });
          return;
        }
        const last = rows.at(-1)!;
        cursor = { createdAt: last.createdAt, id: last.id };
        state.failures = 0;
        await prisma.securityEventForwarding.update({
          where: { id: "default" },
          data: {
            lastCreatedAt: last.createdAt,
            lastEventId: last.id,
            failures: 0,
            nextAttemptAt: null,
          },
        });
        if (rows.length < BATCH_SIZE) return;
      }
    });
}
