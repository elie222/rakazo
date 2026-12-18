import type { ProductAnalytics } from "@rakazo/adapter-kit";
import { createProductAnalytics } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { organizationOwnerId } from "@rakazo/db";
import type { AdminCommand, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

// Below the analytics queue's bound, so each page is delivered before the next is queued.
const PAGE_SIZE = 200;

/**
 * Sets each billing account's customer id on its owner's analytics person, which billing events
 * only do from now on. Setting the same value again changes nothing, so it can be rerun.
 */
export const billingAnalyticsBackfillCommand: AdminCommand = {
  path: ["billing", "analytics-backfill"],
  usage: "[--dry-run]",
  flags: ["dry-run"],
  parse: (args, flags) => {
    if (args.length) return null;
    const dryRun = flags["dry-run"] === true;
    return ({ prisma }) =>
      backfillBillingCustomerIds(prisma, dryRun ? "dry-run" : createProductAnalytics());
  },
};

/** A dry run only counts what a run would set. */
export async function backfillBillingCustomerIds(
  prisma: PrismaClient,
  target: ProductAnalytics | "dry-run" | undefined,
): Promise<AdminResult> {
  if (!target) throw new AdminCommandError("Product analytics is not configured");
  const dryRun = target === "dry-run";
  const analytics = dryRun ? undefined : target;
  let accounts = 0;
  let set = 0;
  let after: string | undefined;
  for (;;) {
    const page = await prisma.billingAccount.findMany({
      select: { organizationId: true, customerId: true },
      orderBy: { organizationId: "asc" },
      take: PAGE_SIZE,
      ...(after ? { cursor: { organizationId: after }, skip: 1 } : {}),
    });
    for (const account of page) {
      accounts += 1;
      const owner = await organizationOwnerId(prisma, account.organizationId);
      if (!owner) continue;
      set += 1;
      analytics?.setPersonProperties(owner, { billingCustomerId: account.customerId });
    }
    await analytics?.flush();
    if (page.length < PAGE_SIZE) break;
    after = page.at(-1)!.organizationId;
  }
  const withoutOwner = accounts - set;
  return {
    text: `${dryRun ? "Would set" : "Set"} the billing customer id for ${set} of ${accounts} billing accounts; ${withoutOwner} have no owner.`,
    json: { dryRun, accounts, set, withoutOwner },
  };
}
