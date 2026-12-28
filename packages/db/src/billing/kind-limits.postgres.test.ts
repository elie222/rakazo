import { BillingKindLimitError } from "@rakazo/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { billingConfiguration } from "./billing-configuration.js";
import { storedCreditAllocations } from "./model-credit-lots.js";
import {
  creditAccount,
  kindUsageThisPeriod,
  reconcileCreditPurchase,
  reserveCredits,
  settleCredits,
  settleCreditsTx,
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

  it("reports settled spend by kind, chat first, and what each limited kind has left", async () => {
    const spend = async (kind: "model" | "image" | "video", usd: number) =>
      settleCredits(prisma, await reserveCredits(prisma, kind, organizationId, usd), usd);
    await spend("image", 0.3);
    await spend("model", 0.1);
    await spend("video", 0.2);
    // A hold still running counts against the limit but is not spend yet.
    await reserveCredits(prisma, "video", organizationId, 0.1);
    expect(await kindUsageThisPeriod(prisma, organizationId)).toEqual([
      { kind: "model", usedMicros: 100_000n },
      { kind: "image", usedMicros: 300_000n },
      {
        kind: "video",
        usedMicros: 200_000n,
        limit: { limitMicros: 500_000n, leftMicros: 200_000n },
      },
    ]);
  });

  // compat-shim(after v0.46.0): the previous release writes paid service calls without a kind.
  it("classifies a paid service call written without a kind", async () => {
    const id = `service:${organizationId}`;
    await prisma.billingEntry.create({
      data: { id, callId: id, source: `call:${id}`, organizationId, amountMicros: -1n },
    });
    expect(await funding(id)).toMatchObject({ kind: "paid_service" });
  });
});
