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
  return async (where: { customerId: string } | { organizationId: string }) => {
    const account = await prisma.billingAccount.findUnique({ where });
    if (!seatPlan(account)) return;
    // The previous writer can still be updating the provider even if our stored
    // quantity looks correct. Compare only after it has refreshed the snapshot.
    await withSeatLease(prisma, account.organizationId, async (assertCurrent) => {
      const current = await prisma.billingAccount.findUnique({ where });
      if (!seatPlan(current) || current.customerId !== account.customerId) return;
      const seats = await organizationSeatCount(prisma, current.organizationId);
      if (current.seats === seats) return;
      await assertCurrent();
      await provider.updateSeats(current.customerId, seats, assertCurrent);
      await assertCurrent();
      await pull(current.customerId);
    });
  };
}
