import type { ProductAnalytics } from "@rakazo/adapter-kit";
import { BillingEmulator, GooglePlayBillingProvider, GooglePlayEmulator } from "@rakazo/adapters";
import type { Actor, AnalyticsEvent, AnalyticsPersonProperties } from "@rakazo/contracts";
import { GOOGLE_PLAY_OWN_KEY } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  billingAccountForOrganization,
  billingConfiguration,
  createDb,
} from "@rakazo/db";
import { getLogContext, runWithLogContext } from "@rakazo/logging";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBillingService, TRIAL_DAYS } from "./billing.js";

const PLANS = billingConfiguration()!.plans;

const dbTests = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
dbTests("plan choice funnel", () => {
  const stamp = `${process.pid}-${Date.now()}`;
  const owner = (name: string) => ({
    userId: `${name}-owner-${stamp}`,
    organizationId: `${name}-org-${stamp}`,
    spaceId: `${name}-space-${stamp}`,
  });
  const { userId, organizationId, spaceId } = owner("funnel");
  const failing = owner("failing");
  const play = owner("play");
  const grace = owner("grace");
  const actor: Actor = {
    userId,
    spaceId,
    email: `funnel-${stamp}@rakazo.test`,
    isDeploymentOwner: false,
  };
  const provider = new BillingEmulator({ modelCredits: true, namespace: `funnel-${stamp}` });
  const events: AnalyticsEvent[] = [];
  const identities: Array<string | undefined> = [];
  const people: Array<[string, AnalyticsPersonProperties]> = [];
  let expectedUser = userId;
  const analytics: ProductAnalytics = {
    capture: (captured, event, identity) => {
      expect(captured).toBe(expectedUser);
      if (event.name === "subscription_started") {
        expect(getLogContext()["client.os"]).toBeUndefined();
        expect(getLogContext()["client.app_version"]).toBeUndefined();
      }
      events.push(event);
      identities.push(identity?.id);
    },
    setPersonProperties: (captured, properties) => people.push([captured, properties]),
    flush: async () => {},
  };
  let prisma: PrismaClient,
    db: ReturnType<typeof createDb>,
    service: ReturnType<typeof createBillingService>;
  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = asSystem(db.prisma);
    const createdAt = new Date();
    for (const fixture of [{ userId, organizationId, spaceId }, failing, play, grace]) {
      await prisma.user.create({
        data: {
          id: fixture.userId,
          name: "Demo owner",
          email: `${fixture.userId}@rakazo.test`,
          emailVerified: false,
        },
      });
      await prisma.organization.create({
        data: {
          id: fixture.organizationId,
          name: "Funnel fixture",
          slug: fixture.organizationId,
          createdAt,
        },
      });
      await prisma.space.create({
        data: {
          id: fixture.spaceId,
          organizationId: fixture.organizationId,
          name: "Personal",
          isDefault: true,
        },
      });
      await prisma.member.create({
        data: {
          id: `member-${fixture.userId}`,
          organizationId: fixture.organizationId,
          userId: fixture.userId,
          role: "owner",
          createdAt,
        },
      });
    }
    service = createBillingService({
      prisma,
      provider,
      webOrigin: "https://example.test",
      analytics,
    });
  });
  afterAll(async () => {
    for (const fixture of [{ userId, organizationId }, failing, play, grace]) {
      await prisma.organization.delete({ where: { id: fixture.organizationId } });
      await prisma.user.delete({ where: { id: fixture.userId } });
    }
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("reports the chosen tier from checkout through the end of its trial, once each", async () => {
    await service.purchaseCredits(actor, { amountCents: 2000, monthly: true });
    await service.selectFunding(actor, "byok", undefined, "year", "pro");
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    expect(provider.byokCheckouts.get(customer)).toMatchObject({
      tier: "pro",
      interval: "year",
      trialDays: TRIAL_DAYS,
    });
    const terms = {
      plan: "own_key",
      tier: "pro",
      interval: "year",
      amountCents: PLANS.pro.annualPriceCents,
      billingProvider: provider.describe().id,
    } as const;
    const subscriptionId = provider.completeByokCheckout(customer);
    // The first payment is still pending when the checkout returns.
    provider.setStatus(customer, "incomplete");
    await service.sync(customer);
    provider.setStatus(customer, "trialing");
    await runWithLogContext({ "client.os": "ios", "client.app_version": "1.2.3" }, () =>
      service.sync(customer),
    );
    await service.sync(customer);
    // The trial's charge is collected after the subscription turns active.
    provider.setStatus(customer, "active");
    await service.sync(customer);
    provider.pay(customer);
    await service.sync(customer);
    await service.sync(customer);
    expect(events).toEqual([
      {
        name: "checkout_opened",
        plan: "credits",
        interval: "month",
        amountCents: 2000,
        billingProvider: provider.describe().id,
      },
      { name: "checkout_opened", ...terms },
      { name: "subscription_started", ...terms, billingCustomerId: customer, trial: true },
      { name: "model_credit_granted" },
      { name: "subscription_first_paid", ...terms, billingCustomerId: customer },
      {
        name: "trial_ended",
        ...terms,
        billingCustomerId: customer,
        converted: true,
        outcome: "paid",
      },
    ]);
    // The analytics provider deduplicates lifecycle events that concurrent syncs both report.
    expect(identities).toEqual([
      undefined,
      undefined,
      subscriptionId,
      undefined,
      organizationId,
      subscriptionId,
    ]);
    expect(people).toEqual([
      [userId, { billingCustomerId: customer }],
      [userId, { billingCustomerId: customer }],
    ]);
  });

  it("reports credits as connected when the purchase that funds them lands, once", async () => {
    await prisma.modelCreditAccount.update({ where: { organizationId }, data: { mode: null } });
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    const before = events.length;
    await service.purchaseCredits(actor, { amountCents: 2000, monthly: false });
    provider.completeCreditCheckout(customer);
    // A purchase by someone whose latest try was not a credits choice is not that try's outcome.
    await service.sync(customer);
    expect(events.slice(before).map((event) => event.name)).not.toContain("model_connected");

    await prisma.modelCreditAccount.update({ where: { organizationId }, data: { mode: null } });
    await prisma.user.update({ where: { id: userId }, data: { pendingCreditsConnect: 2 } });
    await service.sync(customer);
    await service.sync(customer);
    expect(events.slice(before).filter((event) => event.name === "model_connected")).toEqual([
      { name: "model_connected", method: "credits", attempt: 2 },
    ]);
  });

  it("ends a trial once when its first charge fails, and reports the later payment as a recovery", async () => {
    expectedUser = failing.userId;
    const before = events.length;
    await service.selectFunding(
      { ...actor, userId: failing.userId, spaceId: failing.spaceId },
      "byok",
      undefined,
      "month",
      "standard",
    );
    const customer = (await billingAccountForOrganization(prisma, failing.organizationId))!
      .customerId;
    provider.completeByokCheckout(customer);
    await service.sync(customer);
    provider.setStatus(customer, "past_due");
    await service.sync(customer);
    await service.sync(customer);
    // The snapshot confirms payment, but its earlier paid invoices are temporarily unavailable.
    Object.assign(provider, {
      firstPaymentAt: async () => {
        throw new Error("Invoice history unavailable");
      },
    });
    provider.pay(customer);
    await service.sync(customer);
    await service.sync(customer);
    const terms = {
      plan: "own_key",
      tier: "standard",
      interval: "month",
      amountCents: PLANS.standard.monthlyPriceCents,
      billingProvider: provider.describe().id,
      billingCustomerId: customer,
    };
    expect(events.slice(before).filter((event) => event.name !== "checkout_opened")).toEqual([
      { name: "subscription_started", ...terms, trial: true },
      { name: "model_credit_granted" },
      { name: "trial_ended", ...terms, converted: false, outcome: "payment_failed" },
      { name: "subscription_first_paid", ...terms, paymentDateEstimated: true },
      { name: "payment_recovered", ...terms },
    ]);
  });

  async function playTrial(fixture: typeof play) {
    expectedUser = fixture.userId;
    const store = new GooglePlayEmulator();
    const billing = createBillingService({
      prisma,
      provider,
      stores: [new GooglePlayBillingProvider(store.config())],
      webOrigin: "https://example.test",
      analytics,
    });
    const buyer = { ...actor, userId: fixture.userId, spaceId: fixture.spaceId };
    const { accountId } = await billing.startStorePurchase(buyer);
    store.buy(fixture.organizationId, { accountId, trial: true });
    await billing.verifyStorePurchase(buyer, fixture.organizationId);
    const account = await billingAccountForOrganization(prisma, fixture.organizationId);
    const terms = {
      plan: "own_key",
      tier: "standard",
      interval: "month",
      amountCents: GOOGLE_PLAY_OWN_KEY.priceCents.month,
      billingProvider: "google-play",
      billingCustomerId: account!.customerId,
    };
    const sync = async (change: Parameters<typeof store.update>[1]) => {
      store.update(fixture.organizationId, change);
      await billing.syncStorePurchase(fixture.organizationId);
    };
    return { terms, sync };
  }
  const lifecycle = (from: number) =>
    events.slice(from).filter((event) => event.name !== "model_credit_granted");

  it("reports a Play trial from checkout through its first payment", async () => {
    const before = events.length;
    const { terms, sync } = await playTrial(play);
    await sync({});
    await sync({ freeTrial: false });
    await sync({});
    expect(lifecycle(before)).toEqual([
      {
        name: "checkout_opened",
        plan: "own_key",
        tier: "standard",
        interval: "month",
        amountCents: PLANS.standard.monthlyPriceCents,
        billingProvider: "google-play",
      },
      { name: "subscription_started", ...terms, trial: true },
      { name: "subscription_first_paid", ...terms },
      { name: "trial_ended", ...terms, converted: true, outcome: "paid" },
    ]);
  });

  it("cancels a Play trial immediately when payment enters grace period", async () => {
    const before = events.length;
    const { terms, sync } = await playTrial(grace);
    await sync({ subscriptionState: "SUBSCRIPTION_STATE_IN_GRACE_PERIOD" });
    await sync({ freeTrial: false, subscriptionState: "SUBSCRIPTION_STATE_ACTIVE" });
    expect(lifecycle(before)).toEqual([
      {
        name: "checkout_opened",
        plan: "own_key",
        tier: "standard",
        interval: "month",
        amountCents: PLANS.standard.monthlyPriceCents,
        billingProvider: "google-play",
      },
      { name: "subscription_started", ...terms, trial: true },
      { name: "trial_ended", ...terms, converted: false, outcome: "cancelled" },
      { name: "subscription_first_paid", ...terms },
      { name: "subscription_started", ...terms, trial: false },
    ]);
  });
});
