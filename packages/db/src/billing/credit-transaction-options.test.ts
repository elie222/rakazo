import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { reserveCredits, settleCredits } from "./model-credits.js";
import { settleWebSearch } from "./web-search-holds.js";

function transactionSpy(tx: unknown) {
  const $transaction = vi.fn(async (work: (client: unknown) => Promise<unknown>) => work(tx));
  return {
    $transaction,
    prisma: { $transaction } as unknown as PrismaClient,
  };
}

describe("credit-account lock transactions", () => {
  it("gives reserveCredits the shared lock-wait transaction timeout", async () => {
    const { prisma, $transaction } = transactionSpy({
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            balanceMicros: 1_000_000n,
            modelCreditCapMicros: null,
            hasExistingCall: false,
            memberBudgetCents: null,
            lotsClean: true,
            firstLotId: "lot-1",
            firstLotAvailable: 1_000_000n,
            billingSubscriptionId: null,
            billingStatus: null,
            billingByokTier: null,
            billingByokInterval: null,
            billingByokPriceCents: null,
            billingCreditAmountCents: null,
            billingPeriodStartsAt: null,
            billingPeriodEndsAt: null,
          },
        ])
        .mockResolvedValueOnce([{ id: "call-1" }]),
    });

    await reserveCredits(prisma, "model", "org-1", 0.05, { callId: "call-1" });

    expect($transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 20_000 });
  });

  it("gives settleCredits and settleWebSearch the shared lock-wait transaction timeout", async () => {
    const { prisma, $transaction } = transactionSpy({
      billingEntry: {
        findUnique: vi.fn(async () => null),
      },
    });

    await settleCredits(prisma, "res-1", 0.01);
    await settleWebSearch(prisma, "search-1", 0.01);

    expect($transaction).toHaveBeenCalledTimes(2);
    expect($transaction).toHaveBeenNthCalledWith(1, expect.any(Function), { timeout: 20_000 });
    expect($transaction).toHaveBeenNthCalledWith(2, expect.any(Function), { timeout: 20_000 });
  });
});
