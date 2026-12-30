import type { PrismaClient } from "@rakazo/db";
import { organizationOwnerId } from "@rakazo/db";
import type { AdminCommand, AdminResult } from "./admin-command.js";
import type { AnalyticsBackfillTarget } from "./analytics-backfill.js";
import { analyticsBackfillCommand, runAnalyticsBackfill } from "./analytics-backfill.js";

/**
 * Sets each billing account's customer id on its owner's analytics person, which billing events
 * only do from now on. Setting the same value again changes nothing, so it can be rerun.
 */
export const billingAnalyticsBackfillCommand: AdminCommand = analyticsBackfillCommand(
  ["billing", "analytics-backfill"],
  backfillBillingCustomerIds,
);

/** A dry run only counts what a run would set. */
export async function backfillBillingCustomerIds(
  prisma: PrismaClient,
  target: AnalyticsBackfillTarget,
): Promise<AdminResult> {
  const {
    dryRun,
    total: accounts,
    set,
  } = await runAnalyticsBackfill(target, {
    readPage: (after, take) =>
      prisma.billingAccount.findMany({
        select: { organizationId: true, customerId: true },
        orderBy: { organizationId: "asc" },
        take,
        ...(after ? { cursor: { organizationId: after }, skip: 1 } : {}),
      }),
    cursorOf: (account) => account.organizationId,
    personProperties: async (account) => {
      const owner = await organizationOwnerId(prisma, account.organizationId);
      return owner
        ? { userId: owner, properties: { billingCustomerId: account.customerId } }
        : null;
    },
  });
  const withoutOwner = accounts - set;
  return {
    text: `${dryRun ? "Would set" : "Set"} the billing customer id for ${set} of ${accounts} billing accounts; ${withoutOwner} have no owner.`,
    json: { dryRun, accounts, set, withoutOwner },
  };
}
