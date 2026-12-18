import type { BillingByokPlan, BillingProvider, SandboxProvider } from "@rakazo/adapter-kit";
import { sandboxAllowance } from "@rakazo/adapters";
import type { Actor, ByokPlanQuote } from "@rakazo/contracts";
import { BYOK_TIERS } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { billingAccountForOrganization, MICROS_PER_DOLLAR } from "@rakazo/db";
import { subscribedByokPrice } from "./byok-terms.js";
import { withCheckoutLease } from "./checkout-lease.js";

type Dependencies = {
  prisma: PrismaClient;
  provider: BillingProvider;
  sandbox?: SandboxProvider;
  managedOrganization: (actor: Actor) => Promise<{ organizationId: string }>;
  sync: (customerId: string) => Promise<void>;
};

export function createByokPlanChanger({
  prisma,
  provider,
  sandbox,
  managedOrganization,
  sync,
}: Dependencies) {
  return async function changeByokPlan(
    actor: Actor,
    target: (from: BillingByokPlan) => BillingByokPlan | null,
    { resume = false, quote }: { resume?: boolean; quote?: ByokPlanQuote } = {},
  ) {
    const applyChange = provider.changeByokPlan?.bind(provider);
    if (!applyChange) throw new ClientError("NOT_FOUND", "Own-key plan changes are unavailable.");
    const { organizationId } = await managedOrganization(actor);
    await withCheckoutLease(prisma, organizationId, async () => {
      const managed = await managedOrganization(actor);
      if (managed.organizationId !== organizationId)
        throw new ClientError("FORBIDDEN", "This Space changed organizations. Open billing again.");
      const stored = await billingAccountForOrganization(prisma, organizationId);
      if (!stored) throw new ClientError("NOT_FOUND", "No billing account");
      if (stored.storePurchaseToken)
        throw new ClientError("CONFLICT", "Manage your subscription in the app store.");
      // Decide from the provider, in case a webhook has yet to reach the app.
      await sync(stored.customerId);
      const account = await billingAccountForOrganization(prisma, organizationId);
      const conflict = () =>
        new ClientError(
          "CONFLICT",
          quote ? "Your plan changed. Review it and try again." : "No own-key plan to change",
        );
      const subscribed = subscribedByokPrice(account);
      if (
        !account?.subscriptionId ||
        !subscribed ||
        account.creditAmountCents ||
        account.cancelAtPeriodEnd !== resume ||
        (resume
          ? account.status !== "trialing"
          : account.status !== "active" && account.status !== "trialing")
      )
        throw conflict();

      const from = {
        tier: subscribed.tier,
        interval: subscribed.interval,
        amountCents: subscribed.cents,
      };
      const to = target(from);
      if (!to) throw conflict();
      if (
        quote &&
        (quote.tier !== from.tier ||
          quote.interval !== from.interval ||
          quote.state !== account.status ||
          quote.amountCents !== from.amountCents ||
          quote.nextAmountCents !== to.amountCents)
      )
        throw conflict();

      // This period's computer use must already fit the smaller plan's allowance.
      const allowanceCents = BYOK_TIERS[to.tier].computerAllowanceCents;
      if (allowanceCents < BYOK_TIERS[from.tier].computerAllowanceCents && sandbox) {
        const allowance = await sandboxAllowance({ prisma, sandbox }, organizationId);
        if (allowance && allowance.usedMicros > (allowanceCents * MICROS_PER_DOLLAR) / 100)
          throw new ClientError(
            "CONFLICT",
            "This month's computer use is more than the smaller plan includes",
          );
      }
      const changed = await applyChange(account.customerId, account.subscriptionId, {
        from,
        to,
        resume,
      });
      await sync(account.customerId);
      if (!changed) throw conflict();
    });
  };
}
