import { BillingKindLimitError } from "@rakazo/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { billingConfiguration } from "./billing-configuration.js";
import { storedCreditAllocations } from "./model-credit-lots.js";
import {
  creditAccount,
  fundableCreditMicros,
  reconcileCreditPurchase,
  reserveCredits,
  settleCredits,
  settleCreditsTx,
  usedUpKindLimits,
} from "./model-credits.js";

const dbTests = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
dbTests("kind limits", () => {
  let organizationId: string;
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const configuration = billingConfiguration()!;
  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });
  beforeEach(async () => {
    // The trial may spend 50 cents of its included credits on video.
    vi.stubEnv(
      "BILLING_CONFIGURATION",
      JSON.stringify({
        ...configuration,
        plans: {
          ...configuration.plans,
          trial: { ...configuration.plans.trial, limits: { video: 50 } },
        },
      }),
    );
    organizationId = `kind-limit-${process.pid}-${crypto.randomUUID()}`;
    await prisma.organization.create({
      data: {
        id: organizationId,
        name: "Limit fixture",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await prisma.billingAccount.create({
      data: { organizationId, customerId: `cus_${organizationId}`, status: "trialing" },
    });
    await creditAccount(prisma, organizationId);
    // $1.50 of included credit, as the trial's starter grant is.
    const id = `grant:${organizationId}`;
    await prisma.$transaction([
      prisma.billingEntry.create({
        data: { id, source: id, organizationId, amountMicros: 1_500_000n },
      }),
      prisma.modelCreditAccount.update({
        where: { organizationId },
        data: { balanceMicros: { increment: 1_500_000n } },
      }),
      prisma.modelCreditLot.create({
        data: { id, organizationId, amountMicros: 1_500_000n, availableMicros: 1_500_000n },
      }),
    ]);
  });
  afterEach(async () => {
    await prisma.organization.delete({ where: { id: organizationId } });
  });
  afterAll(async () => {
    await prisma.$disconnect();
    await db.pool.end();
  });

  const buy = (cents: number) =>
    reconcileCreditPurchase(prisma, organizationId, {
      id: `${organizationId}-buy`,
      amountCents: cents,
    });
  const funding = async (id: string) => {
    const entry = await prisma.billingEntry.findUniqueOrThrow({ where: { id } });
    const included = storedCreditAllocations(entry)
      .filter(({ lotId }) => lotId.startsWith("grant:"))
      .reduce((sum, { amountMicros }) => sum + BigInt(amountMicros), 0n);
    return { kind: entry.kind, included, total: -entry.amountMicros };
  };

  it("keeps restricted grants separate from ordinary top-ups", async () => {
    await reserveCredits(prisma, "model", organizationId, 1.5);
    await reconcileCreditPurchase(prisma, organizationId, {
      id: organizationId,
      amountCents: 100,
      allowedKinds: ["model", "computer"],
    });
    await expect(reserveCredits(prisma, "image", organizationId, 0.1)).rejects.toThrow();
    await expect(reserveCredits(prisma, "video", organizationId, 0.1)).rejects.toBeInstanceOf(
      BillingKindLimitError,
    );
    expect(await fundableCreditMicros(prisma, "meeting", organizationId, "")).toBe(0n);
    await buy(20);
    await expect(reserveCredits(prisma, "image", organizationId, 0.3)).rejects.toThrow();
    const image = await reserveCredits(prisma, "image", organizationId, 0.1);
    await settleCredits(prisma, image, 0.35);
    expect((await creditAccount(prisma, organizationId)).balanceMicros).toBe(1_000_000n);
    const correct = (cost: number) =>
      prisma.$transaction((tx) => settleCreditsTx(tx, image, cost, true));
    await correct(0.25);
    expect((await creditAccount(prisma, organizationId)).balanceMicros).toBe(1_000_000n);
    await correct(0.15);
    expect((await creditAccount(prisma, organizationId)).balanceMicros).toBe(1_050_000n);
    await correct(0.35);
    await reserveCredits(prisma, "computer", organizationId, 0.4);
    await reserveCredits(prisma, "model", organizationId, 0.6);
    expect((await creditAccount(prisma, organizationId)).balanceMicros).toBe(0n);
  });

  it("pays from included credits up to the limit and from bought credits beyond it", async () => {
    await buy(100);
    const first = await reserveCredits(prisma, "video", organizationId, 0.3);
    expect(await funding(first)).toEqual({ kind: "video", included: 300_000n, total: 300_000n });
    const second = await reserveCredits(prisma, "video", organizationId, 0.4);
    expect(await funding(second)).toEqual({ kind: "video", included: 200_000n, total: 400_000n });
    // Another kind still spends the included credits the limit kept from video.
    const model = await reserveCredits(prisma, "model", organizationId, 0.5);
    expect(await funding(model)).toEqual({ kind: "model", included: 500_000n, total: 500_000n });
  });

  it("refuses what the limit keeps from included credits when nothing was bought", async () => {
    await expect(reserveCredits(prisma, "video", organizationId, 0.6)).rejects.toBeInstanceOf(
      BillingKindLimitError,
    );
    expect((await creditAccount(prisma, organizationId)).balanceMicros).toBe(1_500_000n);
  });

  it("lets concurrent holds share the limit without overspending it", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => reserveCredits(prisma, "video", organizationId, 0.2)),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect((await creditAccount(prisma, organizationId)).balanceMicros).toBe(1_100_000n);
  });

  it("gives a released hold's room back to the limit", async () => {
    const hold = await reserveCredits(prisma, "video", organizationId, 0.5);
    await settleCredits(prisma, hold, 0);
    const again = await reserveCredits(prisma, "video", organizationId, 0.5);
    expect(await funding(again)).toMatchObject({ included: 500_000n });
  });

  it("pays a late charge past the limit from bought credits", async () => {
    await buy(100);
    const late = await reserveCredits(prisma, "video", organizationId, 0.5);
    await settleCredits(prisma, late, 0);
    await reserveCredits(prisma, "video", organizationId, 0.5);
    await prisma.$transaction((tx) => settleCreditsTx(tx, late, 0.25, true));
    expect(await funding(late)).toEqual({ kind: "video", included: 0n, total: 250_000n });
    const entry = await prisma.billingEntry.findUniqueOrThrow({ where: { id: late } });
    expect(entry.fundedMicros).toBe(250_000n);
  });

  it("reports a kind once its limit is used up, with when it resets", async () => {
    const now = new Date();
    await reserveCredits(prisma, "video", organizationId, 0.3);
    expect(await usedUpKindLimits(prisma, organizationId, now)).toEqual([]);
    // A hold still running counts against the limit.
    await reserveCredits(prisma, "video", organizationId, 0.2);
    expect(await usedUpKindLimits(prisma, organizationId, now)).toEqual([
      {
        kind: "video",
        resetsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
      },
    ]);
  });
});
