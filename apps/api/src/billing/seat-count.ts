import type { BillingProvider, BillingSubscriptionStatus } from "@rakazo/adapter-kit";
import { holdsBillingSubscription } from "@rakazo/adapters";
import type { BillingAccount, PrismaClient } from "@rakazo/db";
import { organizationSeatCount } from "@rakazo/db";
import { withSeatLease } from "./checkout-lease.js";

function seatPlan(account: BillingAccount | null): account is BillingAccount {
  const status = account?.status as BillingSubscriptionStatus | null | undefined;
  return Boolean(
    status &&
      holdsBillingSubscription(status) &&
      !account?.creditAmountCents &&
      !account?.byokPriceCents,
  );
}

export function createSeatReconciliation(
  prisma: PrismaClient,
  provider: BillingProvider,
  pull: (customerId: string) => Promise<void>,
) {
  type Target = { customerId: string } | { organizationId: string };
  const pending = new Set<Promise<void>>();

  async function updateSeats(where: Target) {
    const account = await prisma.billingAccount.findUnique({ where });
    if (!seatPlan(account)) return;
    await withSeatLease(prisma, account.organizationId, async (assertCurrent) => {
      let seats = await organizationSeatCount(prisma, account.organizationId);
      for (;;) {
        const current = await prisma.billingAccount.findUnique({ where });
        if (!seatPlan(current) || current.customerId !== account.customerId) return;
        // A billing event just pulled the provider snapshot. A membership change cannot
        // trust a matching local count: an earlier write may have succeeded without its pull.
        if ("customerId" in where && current.seats === seats) return;
        await assertCurrent();
        await provider.updateSeats(current.customerId, seats, assertCurrent);
        await assertCurrent();
        if (current.seats !== seats) await pull(current.customerId);

        // A waiting writer can time out while this lease keeps renewing. Pick up
        // membership changes that committed during the provider calls before releasing it.
        const latest = await organizationSeatCount(prisma, account.organizationId);
        if (latest === seats) return;
        seats = latest;
      }
    });
  }

  return {
    async reconcileSeats(where: Target) {
      const update = updateSeats(where);
      pending.add(update);
      try {
        await update;
      } finally {
        pending.delete(update);
      }
    },
    async drainSeatUpdates() {
      await Promise.allSettled(pending);
    },
  };
}
