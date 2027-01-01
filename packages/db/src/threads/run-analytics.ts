import type { ProductAnalytics } from "@rakazo/adapter-kit";
import { AnalyticsTrigger } from "@rakazo/contracts";
import { normalizeRunError } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { trackStarterCreditRecovery } from "../billing/starter-credit-recovery.js";
import type { PrismaClient } from "../database/client.js";

export const STRATEGIC_INITIATIVE_NONCE_PREFIX = "strategic-initiative";
export const PROACTIVE_PREFIX = `${STRATEGIC_INITIATIVE_NONCE_PREFIX}:personal:`;
export function isPersonalCheckIn(run: { trigger: string; clientNonce?: string | null }) {
  return run.trigger === "routine" && !!run.clientNonce?.startsWith(PROACTIVE_PREFIX);
}

export async function captureRunAnalytics(
  prisma: PrismaClient,
  analytics: ProductAnalytics | undefined,
  runId: string,
  type: "run.started" | "run.completed" | "run.failed",
  posted?: boolean,
): Promise<void> {
  if (!analytics) return;
  try {
    const run = await prisma.run.findUnique({
      where: { id: runId },
      select: {
        userId: true,
        trigger: true,
        clientNonce: true,
        error: true,
        startedAt: true,
        completedAt: true,
        createdAt: true,
      },
    });
    if (!run) return;
    const trigger = AnalyticsTrigger.safeParse(run.trigger);
    if (!trigger.success) return;
    const source = isPersonalCheckIn(run) ? { proactive: true as const } : {};
    const identity = {
      id: runId,
      at: (type === "run.started" ? run.startedAt : run.completedAt) ?? run.createdAt,
    };
    if (type === "run.failed")
      analytics.capture(
        run.userId,
        {
          name: "run_failed",
          ...source,
          trigger: trigger.data,
          // Only the coarse kind leaves the database; the error text itself never does.
          errorKind: normalizeRunError(run.error ?? "").kind ?? "other",
        },
        identity,
      );
    else
      analytics.capture(
        run.userId,
        type === "run.started"
          ? { name: "run_started", trigger: trigger.data, ...source }
          : {
              name: "run_completed",
              trigger: trigger.data,
              ...source,
              ...(source.proactive && posted !== undefined ? { posted } : {}),
            },
        identity,
      );
    if (type === "run.completed" && run.trigger === "user") {
      await trackStarterCreditRecovery(prisma, analytics, run.userId, {
        step: "succeeded",
        runId,
      });
    }
  } catch {
    // Measurement must never turn a committed run into a failed request or worker job.
    getLogger().warn("Run analytics unavailable.");
  }
}
