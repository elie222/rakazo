import type { BillingSubscriptionSnapshot } from "@rakazo/adapter-kit";
import { isUnifiedPlanSubscription } from "@rakazo/contracts";
import { retry } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { ScheduleLifecycleEmail } from "../email/lifecycle-email.js";
import {
  AGENT_IMPORT_EMAIL_DELAY_MS,
  MODEL_CONNECTION_EMAIL_DELAY_MS,
} from "../email/lifecycle-email.js";

/**
 * The mails a plan's start queues for its owner. Concurrent syncs that both see the start queue
 * the same keyed jobs. Scheduling is outside the billing snapshot's transaction, so a brief
 * queue outage is ridden out here and a failure never stops the sync.
 */
export async function schedulePlanStartEmails(
  deps: {
    schedule?: ScheduleLifecycleEmail;
    modelCredits: boolean;
    ownerUserId: (organizationId: string) => Promise<string | undefined>;
  },
  organizationId: string,
  live: BillingSubscriptionSnapshot,
): Promise<void> {
  const { schedule } = deps;
  if (!schedule) return;
  const remind =
    deps.modelCredits &&
    live.byokPlan &&
    !live.creditAmountCents &&
    !isUnifiedPlanSubscription(live);
  // If the first mail is already due, shift both together to keep them a day apart.
  const now = Date.now();
  const start = live.currentPeriodStartsAt?.getTime() ?? now;
  const firstDelay = remind ? MODEL_CONNECTION_EMAIL_DELAY_MS : AGENT_IMPORT_EMAIL_DELAY_MS;
  const base = start + firstDelay > now ? start : now;
  // The owner is looked up inside the guarded call: a failed read must not stop the sync either.
  const queue = (kind: Parameters<ScheduleLifecycleEmail>[0], delayMs: number) =>
    bestEffort(
      `schedule the ${kind} email`,
      retry(
        async () => {
          const userId = await deps.ownerUserId(organizationId);
          if (userId) await schedule(kind, { organizationId, userId }, new Date(base + delayMs));
        },
        { attempts: 3 },
      ),
    );
  // Remind trial owners about unused starter credits. Plans without a trial
  // still get their one-time grant at reminder time.
  if (remind) await queue("model-credit", MODEL_CONNECTION_EMAIL_DELAY_MS);
  // Two days into any plan its owner is shown how to bring an assistant over, unless they
  // already have: a day after the model reminder, so the two never arrive together.
  await queue("agent-import", AGENT_IMPORT_EMAIL_DELAY_MS);
}
