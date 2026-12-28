import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem } from "../database/row-security.js";
import { billingConfiguration } from "./billing-configuration.js";
import { creditAccount, reconcileCreditPurchase, reserveCredits } from "./model-credits.js";
import {
  holdSession,
  reconcileSessionHold,
  sessionStartFunded,
  sessionTimeLeft,
  settleSession,
} from "./session-holds.js";

/** $0.36 an hour: 100 micros a second. */
const HOUR = 360_000;
const minutes = (n: number) => n * 60_000;
const after = (from: Date, ms: number) => new Date(from.getTime() + ms);

const suite = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
suite("meeting and call holds (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let settings: { modelCreditsEnabled: boolean } | null;
  let organizationId: string;
  let spaceId: string;
  let userId: string;
  let botId: string;
  let threadId: string;
  const configuration = billingConfiguration()!;
  const configure = (limits: Record<string, number> = {}) =>
    vi.stubEnv(
      "BILLING_CONFIGURATION",
      JSON.stringify({
        ...configuration,
        kinds: {
          ...configuration.kinds,
          meeting: { multiple: 1, longestHoldMinutes: 10 },
          telephony: { multiple: 1, longestHoldMinutes: 10 },
        },
        plans: { ...configuration.plans, trial: { ...configuration.plans.trial, limits } },
      }),
    );
  const balance = async () => (await creditAccount(system, organizationId)).balanceMicros;
  const holds = (kind: string, id: string) =>
    system.billingEntry.findMany({
      where: { id: { startsWith: `${kind}:${id}` } },
      orderBy: { createdAt: "asc" },
    });
  const meeting = async (data: { closedAt?: Date } = {}) => {
    const id = randomUUID();
    await system.meetingSession.create({
      data: {
        id,
        spaceId,
        userId,
        botId,
        provider: "recall",
        platform: "zoom",
        status: "joined",
        externalId: id,
        expiresAt: after(new Date(), minutes(120)),
        ...data,
      },
    });
    return id;
  };
  const call = async () => {
    const id = randomUUID();
    await system.phoneCall.create({
      data: {
        id,
        spaceId,
        userId,
        botId,
        threadId,
        runId: "run",
        provider: "twilio",
        toNumber: "+14155550100",
        toLabel: "Bistro",
        goal: "Book a table",
        status: "dialing",
        streamTokenHash: "hash",
        maxSeconds: 3600,
      },
    });
    return id;
  };
  const closeMeeting = (id: string, closedAt: Date) =>
    system.meetingSession.update({ where: { id }, data: { closedAt, status: "ended" } });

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
    organizationId = `session-hold-${process.pid}-${randomUUID()}`;
    spaceId = `${organizationId}-space`;
    userId = `${organizationId}-user`;
    await system.organization.create({
      data: {
        id: organizationId,
        name: organizationId,
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await system.space.create({ data: { id: spaceId, organizationId, name: "General" } });
    await system.user.create({
      data: { id: userId, name: "Hold", email: `${userId}@rakazo.test`, emailVerified: true },
    });
    const bot = await system.bot.create({
      data: {
        spaceId,
        userId,
        name: "Atlas",
        color: "ink",
        thread: { create: { spaceId, userId } },
      },
      include: { thread: true },
    });
    botId = bot.id;
    threadId = bot.thread!.id;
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
    await system.user.deleteMany({ where: { id: userId } });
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

  it("holds a meeting up to the longest hold, renews near its end and settles its exact time", async () => {
    const id = await meeting();
    // Ahead of the wall clock, so no time has run past the hold when it is reserved.
    const from = after(new Date(), minutes(1));
    expect(await holdSession(system, "meeting", id, HOUR, from)).toEqual({
      usedUp: false,
      checkAt: after(from, minutes(5)),
    });
    expect(await holds("meeting", id)).toMatchObject([
      { kind: "meeting", amountMicros: -60_000n, pending: true, provider: "recall", botId },
    ]);
    // Held already: a second start reserves nothing, nor does a check far from the end.
    expect(await holdSession(system, "meeting", id, HOUR, from)).toBeNull();
    await sessionTimeLeft(system, "meeting", id, HOUR, after(from, minutes(1)));
    expect(await holds("meeting", id)).toHaveLength(1);

    expect(await sessionTimeLeft(system, "meeting", id, HOUR, after(from, minutes(8)))).toEqual({
      usedUp: false,
      checkAt: after(from, minutes(15)),
    });
    expect(await balance()).toBe(1_380_000n);

    // 12.5 minutes at 100 micros a second.
    await closeMeeting(id, after(from, 750_000));
    await settleSession(system, "meeting", id);
    expect(await holds("meeting", id)).toMatchObject([
      { amountMicros: -60_000n, pending: false, reconciliationState: "complete" },
      { amountMicros: -15_000n, pending: false, reconciliationState: "complete" },
    ]);
    expect(await balance()).toBe(1_425_000n);
    await settleSession(system, "meeting", id);
    expect(await balance()).toBe(1_425_000n);
  });

  it("charges a call only for the time it was answered", async () => {
    const answered = await call();
    const from = after(new Date(), minutes(1));
    await holdSession(system, "telephony", answered, HOUR, from);
    await system.phoneCall.update({
      where: { id: answered },
      data: { connectedAt: after(from, 30_000), endedAt: after(from, 130_000), status: "ended" },
    });
    await settleSession(system, "telephony", answered);
    expect(await holds("telephony", answered)).toMatchObject([
      { kind: "telephony", amountMicros: -10_000n, pending: false },
    ]);

    const unanswered = await call();
    await holdSession(system, "telephony", unanswered, HOUR, from);
    await system.phoneCall.update({
      where: { id: unanswered },
      data: { endedAt: after(from, 45_000), status: "ended" },
    });
    await settleSession(system, "telephony", unanswered);
    expect(await holds("telephony", unanswered)).toMatchObject([{ amountMicros: 0n }]);
    expect(await balance()).toBe(1_490_000n);
  });

  it("refuses beyond the plan's limit, runs out, and moves out once credits are bought", async () => {
    // One cent of the trial's credits: 100 seconds.
    configure({ meeting: 1 });
    const scope = { spaceId, userId };
    expect(await sessionStartFunded(system, "meeting", scope, HOUR, 120)).toBe(false);
    // Other kinds keep the rest of the wallet.
    expect(await sessionStartFunded(system, "telephony", scope, HOUR, 120)).toBe(true);

    const id = await meeting();
    const from = new Date();
    expect((await holdSession(system, "meeting", id, HOUR, from))?.usedUp).toBe(false);
    const late = after(from, 50_000);
    expect(await sessionTimeLeft(system, "meeting", id, HOUR, late)).toEqual({
      usedUp: true,
      checkAt: late,
    });

    await reconcileCreditPurchase(system, organizationId, {
      id: `${organizationId}-buy`,
      amountCents: 100,
    });
    expect(await sessionStartFunded(system, "meeting", scope, HOUR, 120)).toBe(true);
    expect((await sessionTimeLeft(system, "meeting", id, HOUR, late))?.usedUp).toBe(false);
  });

  it("only records sessions on a provider the deployment does not pay, or without billing", async () => {
    const free = await meeting();
    expect(await holdSession(system, "meeting", free, 0)).toBeNull();
    expect(await sessionTimeLeft(system, "meeting", free, 0)).toBeNull();
    await system.deploymentSettings.update({
      where: { id: "default" },
      data: { modelCreditsEnabled: false },
    });
    const unbilled = await call();
    try {
      expect(await holdSession(system, "telephony", unbilled, HOUR)).toBeNull();
      expect(await sessionStartFunded(system, "telephony", { spaceId, userId }, HOUR, 1e9)).toBe(
        true,
      );
    } finally {
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: { modelCreditsEnabled: true },
      });
    }
    expect(await holds("meeting", free)).toEqual([]);
    expect(await holds("telephony", unbilled)).toEqual([]);
    expect(await balance()).toBe(1_500_000n);
  });

  it("charges a session the previous release started from when it is first checked, never before", async () => {
    const id = await meeting();
    const checked = after(new Date(), minutes(1));
    expect(await sessionTimeLeft(system, "meeting", id, HOUR, checked)).toEqual({
      usedUp: false,
      checkAt: after(checked, minutes(5)),
    });
    expect(await system.meetingSession.findUniqueOrThrow({ where: { id } })).toMatchObject({
      hourlyPriceMicros: BigInt(HOUR),
      billedFrom: checked,
    });
    await closeMeeting(id, after(checked, 100_000));
    await settleSession(system, "meeting", id);
    expect(await balance()).toBe(1_490_000n);
  });

  it("charges time a session spent with nothing held as unfunded overage", async () => {
    // Another action holds the whole wallet, so the meeting's hold finds nothing to reserve.
    await reserveCredits(system, "telephony", organizationId, 1.5, {
      callId: `${organizationId}-other`,
      userId,
      spaceId,
      provider: "twilio",
    });
    const id = await meeting();
    const from = after(new Date(), minutes(1));
    expect((await holdSession(system, "meeting", id, HOUR, from))?.usedUp).toBe(true);
    expect(await holds("meeting", id)).toEqual([]);

    await closeMeeting(id, after(from, 100_000));
    await settleSession(system, "meeting", id);
    expect(await holds("meeting", id)).toMatchObject([
      { id: `meeting:${id}:unheld`, amountMicros: -10_000n, pending: false, fundedMicros: 0n },
    ]);
    expect(await balance()).toBe(-10_000n);
    await settleSession(system, "meeting", id);
    expect(await balance()).toBe(-10_000n);
  });

  it("moves the hold only as far as the reservation a concurrent renewal made", async () => {
    const id = await meeting();
    const from = after(new Date(), minutes(1));
    await holdSession(system, "meeting", id, HOUR, from);
    const heldUntil = after(from, minutes(10));
    // A renewal from the same point that could fund only 30 seconds reserved first.
    await reserveCredits(system, "meeting", organizationId, 0.003, {
      callId: `meeting:${id}:${heldUntil.getTime()}`,
      userId,
      spaceId,
      provider: "recall",
    });
    expect(
      (await sessionTimeLeft(system, "meeting", id, HOUR, after(from, minutes(8))))?.usedUp,
    ).toBe(false);
    expect((await system.meetingSession.findUniqueOrThrow({ where: { id } })).heldUntil).toEqual(
      after(heldUntil, 30_000),
    );
    expect(await holds("meeting", id)).toHaveLength(2);
  });

  it("reconciles holds a crash left: open sessions wait, ended ones settle once, strays return", async () => {
    const id = await call();
    const from = new Date(Date.now() - minutes(3));
    await holdSession(system, "telephony", id, HOUR, from);
    const [hold] = await holds("telephony", id);
    const now = new Date();
    expect((await reconcileSessionHold(system, hold!.id, now))!.getTime()).toBeGreaterThan(
      now.getTime(),
    );
    expect((await holds("telephony", id))[0]!.pending).toBe(true);

    await system.phoneCall.update({
      where: { id },
      data: { connectedAt: from, endedAt: after(from, 100_000), status: "ended" },
    });
    expect(await reconcileSessionHold(system, hold!.id, now)).toBeNull();
    expect(await balance()).toBe(1_490_000n);
    await reconcileSessionHold(system, hold!.id, now);
    expect(await balance()).toBe(1_490_000n);

    // A meeting whose bot was deleted with its sessions returns its hold.
    const gone = await meeting();
    await holdSession(system, "meeting", gone, HOUR);
    await system.meetingSession.delete({ where: { id: gone } });
    expect(await reconcileSessionHold(system, `meeting:${gone}`)).toBeNull();
    expect(await balance()).toBe(1_490_000n);
  });
});
