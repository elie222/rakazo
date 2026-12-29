import type { PrismaClient } from "@rakazo/db";
import { extendByokTrialCheckout } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { ScheduleLifecycleEmail } from "../email/lifecycle-email.js";
import {
  CHECKOUT_HELP_EMAIL_DELAY_MS,
  UNFINISHED_CHECKOUT_EMAIL_DELAY_MS,
} from "../email/lifecycle-email.js";

/**
 * Queues the mails for an owner who opens a trial's checkout and never finishes it. They are
 * dropped when due if a plan has started by then; opening checkout again moves them. A failure
 * never stops the checkout.
 */
export async function scheduleUnfinishedCheckoutEmails(
  schedule: ScheduleLifecycleEmail | undefined,
  target: { organizationId: string; userId: string },
): Promise<void> {
  if (!schedule) return;
  const openedAt = Date.now();
  await bestEffort(
    "schedule the unfinished checkout emails",
    Promise.all([
      schedule(
        "unfinished-checkout",
        target,
        new Date(openedAt + UNFINISHED_CHECKOUT_EMAIL_DELAY_MS),
      ),
      schedule("checkout-help", target, new Date(openedAt + CHECKOUT_HELP_EMAIL_DELAY_MS)),
    ]),
  );
}

/** Starts the clock of a trial's checkout session: its hold on the trial, and its mails. */
export async function trialCheckoutOpened(
  deps: { prisma: PrismaClient; scheduleLifecycleEmail?: ScheduleLifecycleEmail },
  organizationId: string,
  userId: string,
  hold: Parameters<typeof extendByokTrialCheckout>[2],
): Promise<void> {
  await extendByokTrialCheckout(deps.prisma, organizationId, hold);
  await scheduleUnfinishedCheckoutEmails(deps.scheduleLifecycleEmail, { organizationId, userId });
}
