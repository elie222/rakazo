import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  reconcileComputerRuns,
  recordComputerRunEnd,
  recordComputerRunStart,
} from "../computers/computer-runs.js";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem } from "../database/row-security.js";
import { billingConfiguration } from "./billing-configuration.js";
import {
  computerStartFunded,
  computerTimeLeft,
  legacyComputerAllowanceLeft,
  reconcileComputerHold,
} from "./computer-holds.js";
import { creditAccount, reconcileCreditPurchase, reserveCredits } from "./model-credits.js";

/** $0.36 an hour: 100 micros a second. */
const HOUR = 360_000;
const minutes = (n: number) => n * 60_000;

const suite = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
suite("computer holds (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let settings: { modelCreditsEnabled: boolean } | null;
  let organizationId: string;
  let spaceId: string;
  let computerId: string;
  const configuration = billingConfiguration()!;
  const configure = (limits: Record<string, number> = {}) =>
    vi.stubEnv(
      "BILLING_CONFIGURATION",
      JSON.stringify({
        ...configuration,
        kinds: {
          ...configuration.kinds,
          computer: { ...configuration.kinds.computer, longestHoldMinutes: 10 },
        },
        plans: { ...configuration.plans, trial: { ...configuration.plans.trial, limits } },
      }),
    );
  const balance = async () => (await creditAccount(system, organizationId)).balanceMicros;
  const holds = (startedAt: Date) =>
    system.billingEntry.findMany({
      where: { id: { startsWith: `computer:${computerId}:${startedAt.getTime()}` } },
      orderBy: { createdAt: "asc" },
    });
  const run = (startedAt: Date) =>
    system.computerRun.findUniqueOrThrow({
      where: { computerId_startedAt: { computerId, startedAt } },
    });
  const start = (startedAt: Date, extra: { ownConnection?: boolean; price?: number } = {}) =>
    recordComputerRunStart(
      system,
      {
        id: computerId,
        spaceId,
        userId: `${organizationId}-user`,
        kind: "boat",
        providerRef: "ref",
        ownConnection: extra.ownConnection,
        hourlyPriceMicros: extra.price ?? HOUR,
      },
      startedAt,
    );

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    system = asSystem(db.prisma);
    settings = await system.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { modelCreditsEnabled: true },
    });
    await system.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", modelCreditsEnabled: true },
      update: { modelCreditsEnabled: true },
    });
  });
  beforeEach(async () => {
    configure();
    organizationId = `computer-hold-${process.pid}-${crypto.randomUUID()}`;
    spaceId = `${organizationId}-space`;
    computerId = `${organizationId}-computer`;
    await system.organization.create({
      data: {
        id: organizationId,
        name: organizationId,
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await system.space.create({ data: { id: spaceId, organizationId, name: "General" } });
    const userId = `${organizationId}-user`;
    await system.user.create({
      data: { id: userId, name: "Hold", email: `${userId}@rakazo.test`, emailVerified: true },
    });
    await system.computer.create({
      data: {
        id: computerId,
        spaceId,
        userId,
        scopeKey: computerId,
        homeKey: computerId,
        kind: "boat",
      },
    });
    await system.billingAccount.create({
      data: { organizationId, customerId: `cus_${organizationId}`, status: "trialing" },
    });
    await creditAccount(system, organizationId);
    // $1.50 of included credit, as the trial's starter grant is.
    const id = `grant:${organizationId}`;
    await runAsSystem("fund the fixture", () =>
      db.prisma.$transaction(async (tx) => {
        await tx.billingEntry.create({
          data: { id, source: id, organizationId, amountMicros: 1_500_000n },
        });
        await tx.modelCreditAccount.update({
          where: { organizationId },
          data: { balanceMicros: { increment: 1_500_000n } },
        });
        await tx.modelCreditLot.create({
          data: { id, organizationId, amountMicros: 1_500_000n, availableMicros: 1_500_000n },
        });
      }),
    );
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await system.computer.deleteMany({ where: { id: computerId } });
    await system.user.deleteMany({ where: { id: `${organizationId}-user` } });
    await system.space.deleteMany({ where: { organizationId } });
    await system.organization.delete({ where: { id: organizationId } });
  });
  afterAll(async () => {
    if (settings)
      await system.deploymentSettings.update({ where: { id: "default" }, data: settings });
    else await system.deploymentSettings.delete({ where: { id: "default" } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("holds up to the longest hold, renews near its end and settles the exact running time", async () => {
    // Ahead of the wall clock, so no time has run past the hold when the start reserves it.
    const startedAt = new Date(Date.now() + minutes(1));
    const time = await start(startedAt);
    expect(time).toEqual({ usedUp: false, checkAt: new Date(startedAt.getTime() + minutes(5)) });
    expect(await holds(startedAt)).toMatchObject([
      { kind: "computer", amountMicros: -60_000n, pending: true, provider: "boat" },
    ]);
    // Far from the end, a check reserves nothing.
    await computerTimeLeft(system, computerId, new Date(startedAt.getTime() + minutes(1)));
    expect(await holds(startedAt)).toHaveLength(1);

    const renewed = await computerTimeLeft(
      system,
      computerId,
      new Date(startedAt.getTime() + minutes(8)),
    );
    expect(renewed).toEqual({
      usedUp: false,
      checkAt: new Date(startedAt.getTime() + minutes(15)),
    });
    expect((await run(startedAt)).heldUntil).toEqual(new Date(startedAt.getTime() + minutes(20)));
    expect(await balance()).toBe(1_380_000n);

    // 12.5 minutes at 100 micros a second.
    await recordComputerRunEnd(
      system,
      { id: computerId, runningSince: startedAt },
      "stopped",
      new Date(startedAt.getTime() + 750_000),
    );
    expect(await holds(startedAt)).toMatchObject([
      { amountMicros: -60_000n, pending: false, reconciliationState: "complete" },
      { amountMicros: -15_000n, pending: false, reconciliationState: "complete" },
    ]);
    expect(await balance()).toBe(1_425_000n);
    expect((await run(startedAt)).settledAt).not.toBeNull();
    // Ending again changes nothing.
    await recordComputerRunEnd(system, { id: computerId, runningSince: null }, "deleted");
    expect(await balance()).toBe(1_425_000n);
  });

  it("refuses beyond the plan's computer limit and runs out unless credits are bought", async () => {
    // One cent of the trial's credits: 100 seconds.
    configure({ computer: 1 });
    const scope = { spaceId, userId: `${organizationId}-user` };
    expect(await computerStartFunded(system, scope, HOUR)).toBe(false);

    const startedAt = new Date();
    expect((await start(startedAt))?.usedUp).toBe(false);
    expect((await run(startedAt)).heldUntil).toEqual(new Date(startedAt.getTime() + 99_000));
    const late = new Date(startedAt.getTime() + 50_000);
    expect(await computerTimeLeft(system, computerId, late)).toEqual({
      usedUp: true,
      checkAt: late,
    });

    // Bought credits pay any kind, so a top-up moves the limit out.
    await reconcileCreditPurchase(system, organizationId, {
      id: `${organizationId}-buy`,
      amountCents: 100,
    });
    expect(await computerStartFunded(system, scope, HOUR)).toBe(true);
    expect((await computerTimeLeft(system, computerId, late))?.usedUp).toBe(false);
  });

  it("only records computers on their owner's connection, unpriced ones, and an unbilled deployment", async () => {
    const own = new Date(Date.now() - minutes(30));
    expect(await start(own, { ownConnection: true })).toBeNull();
    const free = new Date(Date.now() - minutes(20));
    expect(await start(free, { price: 0 })).toBeNull();
    await system.deploymentSettings.update({
      where: { id: "default" },
      data: { modelCreditsEnabled: false },
    });
    const unbilled = new Date(Date.now() - minutes(10));
    try {
      expect(await start(unbilled)).toBeNull();
    } finally {
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { modelCreditsEnabled: true },
      });
    }
    for (const startedAt of [own, free, unbilled]) {
      expect(await run(startedAt)).toMatchObject({ hourlyPriceMicros: null, heldUntil: null });
      expect(await holds(startedAt)).toEqual([]);
    }
    expect(await computerTimeLeft(system, computerId)).toBeNull();
    expect(await balance()).toBe(1_500_000n);
  });

  it("charges a stretch nothing held yet from when it is first checked, never before", async () => {
    // Started by the previous release, or its first hold failed: open and unpriced.
    const startedAt = new Date(Date.now() - minutes(5));
    await system.computerRun.create({
      data: { computerId, spaceId, userId: `${organizationId}-user`, kind: "boat", startedAt },
    });
    const checked = new Date(startedAt.getTime() + minutes(5));
    expect(await computerTimeLeft(system, computerId, checked, HOUR)).toEqual({
      usedUp: false,
      checkAt: new Date(checked.getTime() + minutes(5)),
    });
    expect(await run(startedAt)).toMatchObject({
      hourlyPriceMicros: BigInt(HOUR),
      billedFrom: checked,
      heldUntil: new Date(checked.getTime() + minutes(10)),
    });
    // A reconnect within the stretch finds it held and reserves nothing more.
    expect((await start(startedAt))?.usedUp).toBe(false);
    expect(await holds(startedAt)).toMatchObject([{ amountMicros: -60_000n, pending: true }]);

    // 100 seconds after it was first checked, at 100 micros a second.
    await recordComputerRunEnd(
      system,
      { id: computerId, runningSince: startedAt },
      "idle",
      new Date(checked.getTime() + 100_000),
    );
    expect(await balance()).toBe(1_490_000n);
  });

  it("moves the hold only as far as the reservation a concurrent renewal made", async () => {
    const startedAt = new Date(Date.now() + minutes(1));
    await start(startedAt);
    const heldUntil = new Date(startedAt.getTime() + minutes(10));
    // A renewal from the same point that could fund only 30 seconds reserved first.
    await reserveCredits(system, "computer", organizationId, 0.003, {
      callId: `computer:${computerId}:${startedAt.getTime()}:${heldUntil.getTime()}`,
      userId: `${organizationId}-user`,
      spaceId,
      provider: "boat",
    });
    const late = new Date(startedAt.getTime() + minutes(8));
    expect((await computerTimeLeft(system, computerId, late))?.usedUp).toBe(false);
    expect((await run(startedAt)).heldUntil).toEqual(new Date(heldUntil.getTime() + 30_000));
    expect(await holds(startedAt)).toHaveLength(2);
  });

  it("reconciles holds a crash left: open runs wait, ended runs settle once, strays return", async () => {
    const startedAt = new Date(Date.now() - minutes(3));
    await start(startedAt);
    const [hold] = await holds(startedAt);
    const now = new Date();
    expect((await reconcileComputerHold(system, hold!.id, now))!.getTime()).toBeGreaterThan(
      now.getTime(),
    );
    expect((await holds(startedAt))[0]!.pending).toBe(true);

    // The computer's row is gone and nothing recorded the end: the run reconciler ends and
    // settles it, and the credit reconciler then finds nothing left to do.
    await system.computer.delete({ where: { id: computerId } });
    await reconcileComputerRuns(system);
    const ended = await run(startedAt);
    expect(ended).toMatchObject({ endReason: "deleted" });
    expect(ended.settledAt).not.toBeNull();
    const charged = await balance();
    expect(charged).toBeLessThan(1_500_000n);
    await reconcileComputerHold(system, hold!.id);
    expect(await balance()).toBe(charged);

    // A hold whose run was never recorded is returned.
    const stray = `computer:${computerId}:1`;
    await reserveCredits(system, "computer", organizationId, 0.01, { callId: stray });
    expect(await reconcileComputerHold(system, stray)).toBeNull();
    expect(await system.billingEntry.findUniqueOrThrow({ where: { id: stray } })).toMatchObject({
      amountMicros: 0n,
      pending: false,
    });
    expect(await balance()).toBe(charged);
  });

  it("still settles a pending hold that reconciliation flagged for review", async () => {
    const startedAt = new Date(Date.now() - minutes(2));
    await start(startedAt);
    const [hold] = await holds(startedAt);
    await system.billingEntry.update({
      where: { id: hold!.id },
      data: { reconciliationState: "needs_review", nextReconcileAt: null },
    });

    await recordComputerRunEnd(
      system,
      { id: computerId, runningSince: startedAt },
      "idle",
      new Date(startedAt.getTime() + 50_000),
    );
    expect(await holds(startedAt)).toMatchObject([
      { amountMicros: -5_000n, pending: false, reconciliationState: "complete" },
    ]);
    expect(await balance()).toBe(1_495_000n);
  });

  it("funds legacy own-key subscriptions from computerAllowanceCents without ledger credits, then overflows to bought credits", async () => {
    const now = new Date();
    const periodStart = new Date(now.getTime() - 24 * 60 * 60_000);
    const periodEnd = new Date(now.getTime() + 29 * 24 * 60 * 60_000);
    // Spend all test credits so the organization starts with a $0 ledger balance.
    await reserveCredits(system, "model", organizationId, 1.5, {
      callId: `drain:${organizationId}`,
    });
    expect(await balance()).toBe(0n);

    vi.stubEnv(
      "BILLING_CONFIGURATION",
      JSON.stringify({
        ...configuration,
        kinds: {
          ...configuration.kinds,
          computer: {
            unitPricesUsd: { "standard-hour": 0.075, "large-hour": 0.15, "xlarge-hour": 0.3 },
            longestHoldMinutes: 10,
          },
        },
        plans: {
          ...configuration.plans,
          standard: {
            ...configuration.plans.standard,
            computerAllowanceCents: 15, // 2 hours of standard compute at $0.075/hr
          },
        },
      }),
    );

    await system.billingAccount.update({
      where: { organizationId },
      data: {
        subscriptionId: `sub_${organizationId}`,
        status: "active",
        byokTier: "standard",
        byokInterval: "month",
        byokPriceCents: 1500,
        currentPeriodStartsAt: periodStart,
        currentPeriodEndsAt: periodEnd,
      },
    });

    const scope = { spaceId, userId: `${organizationId}-user` };
    expect(await computerStartFunded(system, scope, 75_000)).toBe(true);
    const initialAllowance = await legacyComputerAllowanceLeft(system, organizationId, now);
    expect(initialAllowance?.remainingMicros).toBe(150_000n);

    // Starting a run uses the legacy allowance without reserving ledger holds.
    const startedAt = new Date(now.getTime() - minutes(30));
    const started = await start(startedAt, { price: 75_000 });
    expect(started?.usedUp).toBe(false);
    expect(await holds(startedAt)).toHaveLength(0);
    expect((await run(startedAt)).hourlyPriceMicros).toBeNull();

    // Once 2 full hours are used in this period, the legacy allowance is exhausted.
    await recordComputerRunEnd(system, { id: computerId, runningSince: startedAt }, "idle", now);
    await system.computerRun.create({
      data: {
        computerId,
        spaceId,
        userId: `${organizationId}-user`,
        kind: "boat",
        providerRef: "ref",
        ownConnection: false,
        startedAt: new Date(now.getTime() - minutes(150)),
        endedAt: new Date(now.getTime() - minutes(60)),
      },
    });
    expect((await legacyComputerAllowanceLeft(system, organizationId, now))?.remainingMicros).toBe(
      0n,
    );
    expect(await computerStartFunded(system, scope, 75_000)).toBe(false);

    // Bought credits seamlessly take over once the legacy allowance is spent.
    await reconcileCreditPurchase(system, organizationId, {
      id: `${organizationId}-topup`,
      amountCents: 50,
    });
    expect(await computerStartFunded(system, scope, 75_000)).toBe(true);
  });
});
