import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "../database/client.js";
import { settleTimedHoldsTx } from "./timed-holds.js";

describe("settleTimedHoldsTx", () => {
  it("constrains reconciliationState so PostgreSQL uses the reconciliation index", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const tx = {
      billingEntry: { findMany },
    } as unknown as Prisma.TransactionClient;

    await settleTimedHoldsTx(tx, "computer:comp-1:1700000000000", 500);

    expect(findMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { id: "computer:comp-1:1700000000000" },
          { id: { startsWith: "computer:comp-1:1700000000000:" } },
        ],
        pending: true,
        reconciliationState: { in: ["pending", "needs_review"] },
      },
      select: { id: true, amountMicros: true },
      orderBy: { createdAt: "asc" },
    });
  });
});
