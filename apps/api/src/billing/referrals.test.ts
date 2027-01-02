import type { BillingProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { byokTierPriceCents } from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import { createReferrals } from "./referrals.js";

function createSettleFixture(modelCredits: { mode: string | null; balanceMicros: bigint } | null) {
  let storedOutcome: string | null = null;
  let rewardedAt: Date | null = null;
  let balanceMicros = modelCredits?.balanceMicros ?? 0n;
  let extendedFreePeriod = false;
  const lots: Array<{
    id: string;
    amountMicros: bigint;
    availableMicros: bigint;
    usedMicros: bigint;
    expiredMicros: bigint;
    expiresAt: Date | null;
  }> =
    balanceMicros > 0n
      ? [
          {
            id: "trial-lot",
            amountMicros: balanceMicros,
            availableMicros: balanceMicros,
            usedMicros: 0n,
            expiredMicros: 0n,
            expiresAt: null,
          },
        ]
      : [];

  const prisma = {
    referral: {
      findUnique: vi.fn(
        async (args?: {
          select?: {
            referrer?: {
              select?: {
                modelCredits?: { select?: { mode?: boolean; balanceMicros?: boolean } };
              };
            };
          };
        }) => {
          const mcSelect = args?.select?.referrer?.select?.modelCredits?.select;
          const selectedCredits = modelCredits
            ? {
                ...(mcSelect?.mode ? { mode: modelCredits.mode } : {}),
                ...(mcSelect?.balanceMicros ? { balanceMicros: modelCredits.balanceMicros } : {}),
              }
            : null;
          return {
            outcome: storedOutcome,
            rewardedAt,
            referrerOrganizationId: "org-referrer",
            referrer: { billing: null, modelCredits: selectedCredits },
          };
        },
      ),
      updateMany: vi.fn(
        async ({
          data,
        }: {
          where: Record<string, unknown>;
          data: { outcome?: string; rewardedAt?: Date };
        }) => {
          if (data.outcome !== undefined && storedOutcome === null) {
            storedOutcome = data.outcome;
            return { count: 1 };
          }
          if (data.rewardedAt !== undefined && rewardedAt === null) {
            rewardedAt = data.rewardedAt;
            return { count: 1 };
          }
          return { count: 0 };
        },
      ),
      findUniqueOrThrow: vi.fn(async () => ({ outcome: storedOutcome })),
    },
    modelCreditAccount: {
      findUnique: vi.fn(async () => ({ organizationId: "org-referrer", balanceMicros })),
      findUniqueOrThrow: vi.fn(async () => ({ organizationId: "org-referrer", balanceMicros })),
      create: vi.fn(async () => ({ organizationId: "org-referrer", balanceMicros })),
      upsert: vi.fn(async () => ({ organizationId: "org-referrer", balanceMicros })),
      update: vi.fn(async ({ data }: { data: { balanceMicros?: { increment?: bigint } } }) => {
        if (data.balanceMicros?.increment) balanceMicros += data.balanceMicros.increment;
        return { organizationId: "org-referrer", balanceMicros };
      }),
    },
    billingEntry: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async ({ create }: { create: { source: string; amountMicros: bigint } }) => ({
        id: "entry-referral",
        source: create.source,
        amountMicros: create.amountMicros,
        disputedMicros: 0n,
      })),
    },
    modelCreditLot: {
      findMany: vi.fn(async () => []),
      aggregate: vi.fn(async () => ({
        _sum: {
          availableMicros: lots.reduce((sum, lot) => sum + lot.availableMicros, 0n),
        },
      })),
      upsert: vi.fn(
        async ({
          create,
        }: {
          create: { id: string; amountMicros: bigint; availableMicros: bigint; expiresAt?: Date };
        }) => {
          const existing = lots.find((lot) => lot.id === create.id);
          if (existing) return existing;
          const lot = {
            id: create.id,
            amountMicros: create.amountMicros,
            availableMicros: create.availableMicros,
            usedMicros: 0n,
            expiredMicros: 0n,
            expiresAt: create.expiresAt ?? null,
          };
          lots.push(lot);
          return lot;
        },
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const lot = lots.find((item) => item.id === where.id);
        if (!lot) throw new Error(`Lot ${where.id} not found`);
        return lot;
      }),
      create: vi.fn(
        async ({
          data,
        }: {
          data: { id: string; amountMicros: bigint; availableMicros: bigint; expiresAt?: Date };
        }) => {
          const lot = {
            id: data.id,
            amountMicros: data.amountMicros,
            availableMicros: data.availableMicros,
            usedMicros: 0n,
            expiredMicros: 0n,
            expiresAt: data.expiresAt ?? null,
          };
          lots.push(lot);
          return lot;
        },
      ),
    },
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join(" ");
      if (sql.includes("purchaseReadApplied")) return [{ purchaseReadApplied: 0n }];
      return [];
    }),
    $executeRaw: vi.fn(async () => {
      extendedFreePeriod = true;
      return 1;
    }),
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(prisma)),
  } as unknown as PrismaClient;

  const provider = {
    grantBalanceCredit: vi.fn(async () => undefined),
  } as unknown as BillingProvider;

  const onCreditsAdded = vi.fn();
  const referrals = createReferrals({
    prisma,
    provider,
    webOrigin: "https://app.example.test",
    onCreditsAdded,
  });

  return {
    referrals,
    onCreditsAdded,
    state: () => ({ storedOutcome, rewardedAt, balanceMicros, extendedFreePeriod }),
  };
}

describe("createReferrals.settle", () => {
  it("rewards a credits-funded trial referrer with credits instead of a free period", async () => {
    const startingBalance = 5_000_000n;
    const rewardCents = byokTierPriceCents("standard", "month")!;
    const fixture = createSettleFixture({ mode: null, balanceMicros: startingBalance });

    await fixture.referrals.settle("org-invited", "card-fp-trial");

    expect(fixture.state()).toEqual({
      storedOutcome: "credits",
      rewardedAt: expect.any(Date),
      balanceMicros: startingBalance + BigInt(rewardCents) * 10_000n,
      extendedFreePeriod: false,
    });
    expect(fixture.onCreditsAdded).toHaveBeenCalledExactlyOnceWith("org-referrer");
  });

  it("does not pick credits for a byok referrer who still has a credit balance", async () => {
    const startingBalance = 5_000_000n;
    const fixture = createSettleFixture({ mode: "byok", balanceMicros: startingBalance });

    await fixture.referrals.settle("org-invited", "card-fp-byok");

    expect(fixture.state()).toEqual({
      storedOutcome: "free_period",
      rewardedAt: expect.any(Date),
      balanceMicros: startingBalance,
      extendedFreePeriod: true,
    });
  });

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
