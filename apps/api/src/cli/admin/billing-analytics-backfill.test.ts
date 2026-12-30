import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { AdminCommandError } from "./admin-command.js";
import { backfillBillingCustomerIds } from "./billing-analytics-backfill.js";

// One more than a page, so the run reads past the first.
const accounts = Array.from({ length: 201 }, (_, index) => ({
  organizationId: `org_${String(index).padStart(3, "0")}`,
  customerId: `cus_${index}`,
}));

const prisma = {
  billingAccount: {
    findMany: async ({ take, cursor }: { take: number; cursor?: { organizationId: string } }) => {
      const start = cursor
        ? accounts.findIndex((account) => account.organizationId === cursor.organizationId) + 1
        : 0;
      return accounts.slice(start, start + take);
    },
  },
  member: {
    // The first organization has only an admin left.
    findMany: async ({ where }: { where: { organizationId: string } }) =>
      where.organizationId === "org_000"
        ? [{ userId: "user_admin", role: "admin" }]
        : [{ userId: `owner_${where.organizationId}`, role: "member,owner" }],
  },
} as unknown as PrismaClient;

describe("billing analytics backfill", () => {
  it("counts without sending anything on a dry run", async () => {
    await expect(backfillBillingCustomerIds(prisma, "dry-run")).resolves.toMatchObject({
      json: { dryRun: true, accounts: 201, set: 200, withoutOwner: 1 },
    });
  });

  it("sets each owner's customer id and delivers every page", async () => {
    const analytics = { capture: vi.fn(), setPersonProperties: vi.fn(), flush: vi.fn() };
    await expect(backfillBillingCustomerIds(prisma, analytics)).resolves.toMatchObject({
      json: { dryRun: false, accounts: 201, set: 200, withoutOwner: 1 },
    });
    expect(analytics.setPersonProperties).toHaveBeenCalledTimes(200);
    expect(analytics.setPersonProperties).toHaveBeenLastCalledWith("owner_org_200", {
      billingCustomerId: "cus_200",
    });
    expect(analytics.flush).toHaveBeenCalledTimes(2);
    expect(analytics.capture).not.toHaveBeenCalled();
  });

  it("refuses to run when product analytics is not configured", async () => {
    await expect(backfillBillingCustomerIds(prisma, undefined)).rejects.toBeInstanceOf(
      AdminCommandError,
    );
  });
});
