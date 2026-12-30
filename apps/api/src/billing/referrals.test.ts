import type { BillingProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { createReferrals } from "./referrals.js";

describe("createReferrals.settle", () => {
  it("catches free_period transaction failures so billing sync is never aborted", async () => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));

    try {
      const prisma = {
        referral: {
          findUnique: vi.fn(async () => ({
            outcome: "free_period",
            rewardedAt: null,
            referrerOrganizationId: "org-referrer",
            referrer: { billing: null, modelCredits: null },
          })),
        },
        $transaction: vi.fn(async () => {
          throw new Error("serialization failure");
        }),
      } as unknown as PrismaClient;

      const provider = {
        grantBalanceCredit: vi.fn(async () => undefined),
      } as unknown as BillingProvider;

      const referrals = createReferrals({
        prisma,
        provider,
        webOrigin: "https://app.example.test",
      });

      await expect(referrals.settle("org-invited", "card-fp-1")).resolves.toBeUndefined();
      expect(sink.events.some((event) => event.message === "referral reward failed")).toBe(true);
    } finally {
      installLogger(previous);
    }
  });

  it("returns null status when creating a referral code hits a missing organization FK (P2003)", async () => {
    const fkError = Object.assign(new Error("Foreign key constraint violated"), {
      code: "P2003",
    });
    const prisma = {
      referralCode: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async () => {
          throw fkError;
        }),
      },
      referral: {
        count: vi.fn(async () => 0),
      },
    } as unknown as PrismaClient;

    const provider = {
      grantBalanceCredit: vi.fn(async () => undefined),
    } as unknown as BillingProvider;

    const referrals = createReferrals({
      prisma,
      provider,
      webOrigin: "https://app.example.test",
    });

    await expect(referrals.status("org-deleted", true)).resolves.toBeNull();
  });
});
