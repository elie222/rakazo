import type { AnalyticsEvent } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem } from "../database/row-security.js";
import { captureRunAnalytics } from "../threads/run-analytics.js";
import { trialTerms } from "./billing-configuration.js";
import {
  claimFirstGrantSpend,
  grantModelCredit,
  holdsUnspentCreditGrant,
  modelCreditGrantId,
} from "./model-credit-grant.js";
import {
  creditAccount,
  reconcileCreditPurchase,
  reserveCredits,
  settleCredits,
} from "./model-credits.js";
import {
  rememberStarterCreditFailure,
  trackStarterCreditRecovery,
} from "./starter-credit-recovery.js";

/** The trial's included credit, in micros. */
const GRANT = BigInt(trialTerms()!.includedCreditCents) * 10_000n;

const dbTests = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
dbTests("model credit grant", () => {
  const stamp = `grant-${process.pid}-${Date.now()}`;
  const ids: string[] = [];
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = asSystem(db.prisma);
  });
  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: { startsWith: stamp } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  /** An organization on a running own-key plan, owned by `owner` (a new person by default). */
  async function ownKeyPlan(
    label: string,
    plan: { status?: string; cancelAtPeriodEnd?: boolean; creditAmountCents?: number } = {},
    owner = `${stamp}-${label}`,
  ) {
    const id = `${stamp}-${label}`;
    if (owner === id) {
      ids.push(owner);
      await prisma.user.create({
        data: { id: owner, name: "Alex", email: `${owner}@example.test`, emailVerified: true },
      });
    }
    await prisma.organization.create({
      data: { id, name: "Example", slug: id, createdAt: new Date() },
    });
    await prisma.member.create({
      data: { id, organizationId: id, userId: owner, role: "owner", createdAt: new Date() },
    });
    await prisma.billingAccount.create({
      data: {
        organizationId: id,
        customerId: `${id}-customer`,
        status: plan.status ?? "trialing",
        cancelAtPeriodEnd: plan.cancelAtPeriodEnd ?? false,
        creditAmountCents: plan.creditAmountCents ?? null,
      },
    });
    await creditAccount(prisma, id);
    await prisma.modelCreditAccount.update({
      where: { organizationId: id },
      data: { mode: "byok" },
    });
    return { organizationId: id, ownerUserId: owner };
  }
  const balance = async (organizationId: string) =>
    (await creditAccount(prisma, organizationId)).balanceMicros;

  it("gives an organization one grant however many times it is asked, journalled as a grant", async () => {
    const target = await ownKeyPlan("once");
    const results = await Promise.all(
      Array.from({ length: 4 }, () => grantModelCredit(prisma, target)),
    );
    expect(results.sort()).toEqual([
      "already-granted",
      "already-granted",
      "already-granted",
      "granted",
    ]);
    expect(await grantModelCredit(prisma, target)).toBe("already-granted");
    expect(await balance(target.organizationId)).toBe(GRANT);
    const id = modelCreditGrantId(target.organizationId);
    expect(await prisma.modelCreditLot.findUnique({ where: { id } })).toMatchObject({
      amountMicros: GRANT,
      availableMicros: GRANT,
      expiresAt: null,
    });
    const journal = await prisma.billingAuditEvent.findMany({
      where: { organizationId: target.organizationId, kind: "grant" },
    });
    expect(journal).toEqual([expect.objectContaining({ amountMicros: GRANT })]);
    expect(
      (await prisma.user.findUnique({ where: { id: target.ownerUserId } }))?.modelCreditGrantedAt,
    ).toBeInstanceOf(Date);
  });

  it("gives an owner one grant across their organizations", async () => {
    const first = await ownKeyPlan("owner-first");
    const second = await ownKeyPlan("owner-second", {}, first.ownerUserId);
    expect(await grantModelCredit(prisma, first)).toBe("granted");
    expect(await grantModelCredit(prisma, second)).toBe("ineligible");
    expect(await balance(second.organizationId)).toBe(0n);
  });

  it("tells a later owner of a granted organization that it gave them nothing", async () => {
    const target = await ownKeyPlan("handed-over");
    expect(await grantModelCredit(prisma, target)).toBe("granted");
    const next = `${target.organizationId}-next`;
    ids.push(next);
    await prisma.user.create({
      data: { id: next, name: "Sam", email: `${next}@example.test`, emailVerified: true },
    });
    await prisma.member.create({
      data: {
        id: next,
        organizationId: target.organizationId,
        userId: next,
        role: "owner",
        createdAt: new Date(),
      },
    });
    expect(await grantModelCredit(prisma, { ...target, ownerUserId: next })).toBe("ineligible");
    expect(await balance(target.organizationId)).toBe(GRANT);
  });

  it.each([
    ["an ended plan", { status: "canceled" }],
    ["an unpaid plan", { status: "unpaid" }],
    ["a cancelling trial", { cancelAtPeriodEnd: true }],
    ["a plan with monthly credits", { creditAmountCents: 2000 }],
  ])("gives nothing to %s", async (label, plan) => {
    const target = await ownKeyPlan(label.replaceAll(" ", "-"), plan);
    expect(await grantModelCredit(prisma, target)).toBe("ineligible");
    expect(await balance(target.organizationId)).toBe(0n);
    expect(
      (await prisma.user.findUnique({ where: { id: target.ownerUserId } }))?.modelCreditGrantedAt,
    ).toBeNull();
  });

  it("gives nothing to an organization on hosted credits, or to someone who is not its owner", async () => {
    const credits = await ownKeyPlan("credits-mode");
    await prisma.modelCreditAccount.update({
      where: { organizationId: credits.organizationId },
      data: { mode: "credits" },
    });
    expect(await grantModelCredit(prisma, credits)).toBe("ineligible");
    const demoted = await ownKeyPlan("demoted");
    await prisma.member.update({ where: { id: demoted.organizationId }, data: { role: "member" } });
    expect(await grantModelCredit(prisma, demoted)).toBe("ineligible");
  });

  it("attributes one completed starter-funded reply to a matching recovery click", async () => {
    const target = await ownKeyPlan("recovery");
    await grantModelCredit(prisma, target);
    const { ownerUserId: userId, organizationId } = target;
    const spaceId = organizationId;
    await prisma.space.create({ data: { id: spaceId, organizationId, name: "Test" } });
    const { id: botId } = await prisma.bot.create({
      data: { spaceId, userId, name: "Bot", color: "blue" },
    });
    const { id: threadId } = await prisma.thread.create({ data: { spaceId, userId, botId } });
    const refs = { spaceId, userId, botId, threadId };
    const { id: taskId } = await prisma.task.create({
      data: { ...refs, prompt: "hello", status: "completed" },
    });
    const events: AnalyticsEvent[] = [];
    const analytics = {
      capture: (_: string, event: AnalyticsEvent) => events.push(event),
      setPersonProperties() {},
      async flush() {},
    };
    const failure = {
      method: "api_key",
      provider: "openai",
      surface: "ios",
      errorKind: "auth",
      attempt: 2,
    } as const;
    await prisma.user.update({ where: { id: userId }, data: { modelConnectStarts: 2 } });
    await rememberStarterCreditFailure(prisma, userId, failure);
    const show = () =>
      trackStarterCreditRecovery(prisma, analytics, userId, { step: "shown", surface: "ios" });
    const click = (attempt: number) =>
      trackStarterCreditRecovery(prisma, analytics, userId, { step: "clicked", attempt });
    expect(await click(2)).toBeNull();
    expect(await Promise.all([show(), show()])).toEqual([2, 2]);
    expect(await click(1)).toBeNull();
    await click(2);
    const { id: runId } = await prisma.run.create({
      data: { ...refs, taskId, status: "completed", completedAt: new Date(), trigger: "user" },
    });
    const complete = () => captureRunAnalytics(prisma, analytics, runId, "run.completed");
    await prisma.message.create({
      data: { runId, threadId, botId, seq: 1, role: "bot", blocks: [{ kind: "text", text: "Hi" }] },
    });
    const reservation = await reserveCredits(prisma, "model", organizationId, 0.05, {
      userId,
      spaceId,
      runId,
    });
    expect(events.filter((e) => e.name.startsWith("starter_"))).toEqual([
      { name: "starter_credits_recovery_shown", ...failure },
      { name: "starter_credits_recovery_clicked", ...failure },
    ]);
    await settleCredits(prisma, reservation, 0.01);
    await Promise.all([complete(), complete()]);
    expect(events.filter((e) => e.name === "starter_credits_recovery_succeeded")).toEqual([
      { name: "starter_credits_recovery_succeeded", ...failure },
    ]);
  });

  it("records the grant's first spend once, when a call draws on it", async () => {
    const target = await ownKeyPlan("spend");
    await grantModelCredit(prisma, target);
    expect(await claimFirstGrantSpend(prisma, target.organizationId)).toBe(false);
    const reservation = await reserveCredits(prisma, "model", target.organizationId, 0.05);
    await settleCredits(prisma, reservation, 0.05);
    const claims = await Promise.all([
      claimFirstGrantSpend(prisma, target.organizationId),
      claimFirstGrantSpend(prisma, target.organizationId),
    ]);
    expect(claims.sort()).toEqual([false, true]);
    expect(await balance(target.organizationId)).toBe(GRANT - 50_000n);
  });

  it("finds a grant only while some of it is left, not other credit an own-key plan kept", async () => {
    const target = await ownKeyPlan("unspent");
    await reconcileCreditPurchase(prisma, target.organizationId, {
      id: `${target.organizationId}-purchase`,
      amountCents: 500,
    });
    expect(await holdsUnspentCreditGrant(prisma, target.organizationId)).toBe(false);
    await grantModelCredit(prisma, target);
    expect(await holdsUnspentCreditGrant(prisma, target.organizationId)).toBe(true);
    await prisma.modelCreditLot.update({
      where: { id: modelCreditGrantId(target.organizationId) },
      data: { availableMicros: 0n, usedMicros: GRANT },
    });
    expect(await holdsUnspentCreditGrant(prisma, target.organizationId)).toBe(false);
  });
});
