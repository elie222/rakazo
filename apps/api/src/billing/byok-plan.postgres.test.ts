import type { MediaGenerationProvider, SandboxProvider } from "@rakazo/adapter-kit";
import type * as Adapters from "@rakazo/adapters";
import {
  AppStoreBillingProvider,
  AppStoreEmulator,
  BillingEmulator,
  GooglePlayBillingProvider,
  GooglePlayEmulator,
  sandboxAllowance,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { sandboxAllowanceHours } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  billingAccountForOrganization,
  billingConfiguration,
  createBillingAccount,
  createDb,
  planComputerSize,
  spaceHasModelAccess,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createBillingService } from "./billing.js";

const { plans: PLANS } = billingConfiguration()!;
const PLAN_CREDIT_USD = PLANS.standard.includedCreditCents / 100;
const TRIAL_CREDIT_USD = PLANS.trial.includedCreditCents / 100;

// Computer use is read from runs and deployment settings that other suites share; tests set it.
vi.mock("@rakazo/adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof Adapters>()),
  sandboxAllowance: vi.fn(async () => null),
}));

const dbTests = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
dbTests("own-key plan", () => {
  const stamp = `${process.pid}-${Date.now()}`;
  const userId = `byok-owner-${stamp}`,
    organizationId = `byok-org-${stamp}`,
    spaceId = `byok-space-${stamp}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `byok-${stamp}@rakazo.test`,
    isDeploymentOwner: false,
  };
  const provider = new BillingEmulator({ modelCredits: true, namespace: `byok-${stamp}` });
  let prisma: PrismaClient,
    db: ReturnType<typeof createDb>,
    service: ReturnType<typeof createBillingService>;
  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = asSystem(db.prisma);
    const createdAt = new Date();
    await prisma.user.create({
      data: { id: userId, name: "Demo owner", email: actor.email, emailVerified: false },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Own-key fixture", slug: organizationId, createdAt },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "Personal", isDefault: true },
    });
    await prisma.member.create({
      data: { id: `member-${stamp}`, organizationId, userId, role: "owner", createdAt },
    });
    service = createBillingService({ prisma, provider, webOrigin: "https://example.test" });
  });
  afterAll(async () => {
    await prisma.organization.delete({ where: { id: organizationId } });
    await prisma.user.delete({ where: { id: userId } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("binds store access to the checkout workspace and survives duplicate and web notifications", async () => {
    const play = new GooglePlayEmulator();
    const billing = createBillingService({
      prisma,
      provider,
      stores: [new GooglePlayBillingProvider(play.config())],
      webOrigin: "https://example.test",
    });
    try {
      const { accountId } = await billing.startStorePurchase(actor);
      play.buy("foreign", { accountId: "other" });
      await expect(billing.verifyStorePurchase(actor, "foreign")).rejects.toThrow(/workspace/);
      play.buy("abandoned", { accountId });
      play.update("abandoned", { subscriptionState: "SUBSCRIPTION_STATE_PENDING" });
      await billing.verifyStorePurchase(actor, "abandoned");
      play.update("abandoned", {
        subscriptionState: "SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED",
      });
      await billing.syncStorePurchase("abandoned");
      await expect(billing.status(actor)).resolves.toMatchObject({ trialAvailable: true });
      await billing.startStorePurchase(actor);
      play.buy("purchase", { accountId, trial: true });
      play.update("purchase", { subscriptionState: "SUBSCRIPTION_STATE_PENDING" });
      await billing.verifyStorePurchase(actor, "purchase");
      await expect(billingAccountForOrganization(prisma, organizationId)).resolves.toMatchObject({
        storeCheckoutUntil: null,
        storePurchaseToken: "purchase",
        subscribedAt: null,
      });
      expect(play.subscriptions.get("purchase")?.acknowledged).toBe(false);
      await expect(billing.status(actor)).resolves.toMatchObject({ access: false, balanceUsd: 0 });
      await expect(billing.checkout(actor)).rejects.toThrow(/app store/);
      play.update("purchase", { subscriptionState: "SUBSCRIPTION_STATE_ACTIVE" });
      await billing.syncStorePurchase("purchase");
      expect(play.subscriptions.get("purchase")?.acknowledged).toBe(true);
      const account = await billingAccountForOrganization(prisma, organizationId);
      await billing.sync(account!.customerId);
      await billing.syncStorePurchase("purchase");
      await expect(billing.status(actor)).resolves.toMatchObject({
        storeManaged: true,
        balanceUsd: TRIAL_CREDIT_USD,
        access: true,
        state: "trialing",
        funding: "byok",
        byokPriceCents: 1500,
      });
      // Converting from trial to a paid legacy Play subscription must not grant unified AI credits.
      play.update("purchase", { freeTrial: false });
      await billing.syncStorePurchase("purchase");
      const paidStatus = await billing.status(actor);
      expect(paidStatus).toMatchObject({
        storeManaged: true,
        balanceUsd: TRIAL_CREDIT_USD,
        access: true,
        state: "active",
        funding: "byok",
        byokPriceCents: 1500,
      });
      expect(paidStatus.unifiedPlan).toBeUndefined();
      await expect(billing.checkout(actor)).rejects.toThrow(/app store/);
      await expect(billing.portal(actor)).resolves.toMatchObject({
        url: expect.stringContaining("play.google.com"),
      });
      play.update("purchase", { subscriptionState: "SUBSCRIPTION_STATE_EXPIRED" });
      await billing.syncStorePurchase("purchase");
      await expect(billing.status(actor)).resolves.toMatchObject({
        access: false,
        state: "canceled",
      });
    } finally {
      await prisma.billingAccount.deleteMany({ where: { organizationId } });
      await prisma.modelCreditAccount.deleteMany({ where: { organizationId } });
    }
  });

  it("sells through both stores and says when only the subscriber can cancel", async () => {
    const play = new GooglePlayEmulator();
    const appStore = new AppStoreEmulator();
    const billing = createBillingService({
      prisma,
      provider,
      stores: [
        new GooglePlayBillingProvider(play.config()),
        new AppStoreBillingProvider(appStore.config()),
      ],
      webOrigin: "https://example.test",
    });
    try {
      await expect(billing.status(actor)).resolves.toMatchObject({
        storeBilling: "google-play",
        appStoreBilling: true,
      });
      await billing.startStorePurchase(actor);
      await expect(billing.checkout(actor)).rejects.toThrow(/app store/);
      await billing.abandonStorePurchase(actor);
      await expect(billing.checkout(actor)).resolves.toMatchObject({ url: expect.any(String) });
      const { accountId } = await billing.startStorePurchase(actor);
      const token = appStore.buy("1", { accountId });
      await billing.verifyStorePurchase(actor, token);
      const legacyApple = await billing.status(actor);
      expect(legacyApple).toMatchObject({
        access: true,
        state: "active",
        balanceUsd: 0,
        byokPriceCents: 1500,
        storeManaged: true,
        storeCancelRequired: true,
      });
      expect(legacyApple.unifiedPlan).toBeUndefined();
      await expect(billing.portal(actor)).resolves.toMatchObject({
        url: expect.stringContaining("apps.apple.com"),
      });
      await expect(billing.deletionNeedsStoreCancel(userId)).resolves.toBe(true);
      // Deleting the organization must not fail on a store it cannot cancel with.
      await billing.cancelOrganizationSubscriptions(organizationId);
      appStore.update("1", { autoRenew: false });
      await billing.syncStorePurchase(token);
      expect((await billing.status(actor)).storeCancelRequired).toBeUndefined();
      await expect(billing.deletionNeedsStoreCancel(userId)).resolves.toBe(false);
    } finally {
      await prisma.billingAccount.deleteMany({ where: { organizationId } });
      await prisma.modelCreditAccount.deleteMany({ where: { organizationId } });
    }
  });

  it("grants monthly included AI credits for unified $20 Play and App Store plans", async () => {
    const play = new GooglePlayEmulator();
    const appStore = new AppStoreEmulator();
    const billing = createBillingService({
      prisma,
      provider,
      stores: [
        new GooglePlayBillingProvider(play.config()),
        new AppStoreBillingProvider(appStore.config()),
      ],
      webOrigin: "https://example.test",
    });
    try {
      const first = await billing.startStorePurchase(actor);
      play.buy("unified-play", { accountId: first.accountId, plan: "unified" });
      await billing.verifyStorePurchase(actor, "unified-play");
      await expect(billing.status(actor)).resolves.toMatchObject({
        access: true,
        state: "active",
        byokPriceCents: 2000,
        unifiedPlan: true,
        balanceUsd: PLAN_CREDIT_USD,
      });
      play.update("unified-play", { subscriptionState: "SUBSCRIPTION_STATE_EXPIRED" });
      await billing.syncStorePurchase("unified-play");
      await prisma.billingAccount.deleteMany({ where: { organizationId } });
      await prisma.modelCreditAccount.deleteMany({ where: { organizationId } });

      const second = await billing.startStorePurchase(actor);
      const appleToken = appStore.buy("2", { accountId: second.accountId, plan: "unified" });
      await billing.verifyStorePurchase(actor, appleToken);
      await expect(billing.status(actor)).resolves.toMatchObject({
        access: true,
        state: "active",
        byokPriceCents: 2000,
        unifiedPlan: true,
        balanceUsd: PLAN_CREDIT_USD,
      });
    } finally {
      await prisma.billingAccount.deleteMany({ where: { organizationId } });
      await prisma.modelCreditAccount.deleteMany({ where: { organizationId } });
    }
  });

  it("replaces a Google Play trial with an immediate unified paid plan", async () => {
    const play = new GooglePlayEmulator();
    const billing = createBillingService({
      prisma,
      provider,
      stores: [new GooglePlayBillingProvider(play.config())],
      webOrigin: "https://example.test",
    });
    // Earlier tests used this owner's one trial.
    await prisma.user.update({
      where: { id: userId },
      data: { billingTrialUsedAt: null, byokTrialUsedAt: null },
    });
    try {
      const trialStart = await billing.startStorePurchase(actor);
      play.buy("trial-play", { accountId: trialStart.accountId, plan: "legacy", trial: true });
      await billing.verifyStorePurchase(actor, "trial-play");
      await expect(billing.status(actor)).resolves.toMatchObject({
        access: true,
        state: "trialing",
        storeManaged: true,
      });
      await expect(billing.startStorePurchase(actor, "other-token")).rejects.toThrow(
        /different workspace/,
      );
      await expect(billing.startStorePurchase(actor, "trial-play")).resolves.toEqual(trialStart);
      play.buy("immediate-play", { accountId: trialStart.accountId, plan: "immediate" });
      play.update("immediate-play", { linkedPurchaseToken: "trial-play" });
      await billing.verifyStorePurchase(actor, "immediate-play");
      await expect(billing.status(actor)).resolves.toMatchObject({
        access: true,
        state: "active",
        byokPriceCents: 2000,
        unifiedPlan: true,
        storeManaged: true,
      });
    } finally {
      await prisma.billingAccount.deleteMany({ where: { organizationId } });
      await prisma.modelCreditAccount.deleteMany({ where: { organizationId } });
    }
  });

  it("reports when free access ends even if the granted tier expires sooner", async () => {
    const tierExpiry = new Date(Date.now() + 86_400_000);
    const accessExpiry = new Date(tierExpiry.getTime() + 86_400_000);
    await prisma.modelCreditAccount.create({
      data: {
        organizationId,
        mode: "byok",
        byokFreeUntil: accessExpiry,
        freeByokTiers: { create: { tier: "max", expiresAt: tierExpiry } },
      },
    });
    try {
      await expect(service.status(actor)).resolves.toMatchObject({
        access: true,
        byokTier: "max",
        byokFreeUntil: accessExpiry.toISOString(),
      });
    } finally {
      await prisma.modelCreditAccount.delete({ where: { organizationId } });
    }
  });

  it("keeps the recoverable subscription visible during a named grant", async () => {
    const expiry = new Date(Date.now() + 86_400_000);
    await prisma.modelCreditAccount.create({
      data: {
        organizationId,
        mode: "byok",
        byokFreeUntil: expiry,
        freeByokTiers: { create: { tier: "max", expiresAt: expiry } },
      },
    });
    try {
      await createBillingAccount(prisma, { organizationId, customerId: `recovery-${stamp}` });
      await prisma.billingAccount.update({
        where: { organizationId },
        data: {
          status: "past_due",
          subscriptionId: `subscription-${stamp}`,
          subscribedAt: new Date(),
          byokTier: "pro",
          byokInterval: "year",
          byokPriceCents: PLANS.pro.annualPriceCents,
        },
      });
      await expect(service.status(actor)).resolves.toMatchObject({
        access: false,
        state: "past_due",
        byokTier: "pro",
        byokInterval: "year",
        byokPriceCents: PLANS.pro.annualPriceCents,
        byokFreeUntil: null,
      });
    } finally {
      await prisma.billingAccount.deleteMany({ where: { organizationId } });
      await prisma.modelCreditAccount.delete({ where: { organizationId } });
    }
  });

  it("stays free without a checkout during the free period", async () => {
    const freeUntil = new Date(Date.now() + 86_400_000);
    await prisma.modelCreditAccount.create({
      data: { organizationId, mode: "byok", byokFreeUntil: freeUntil },
    });
    await expect(service.selectFunding(actor, "byok")).resolves.toEqual({ ok: true });
    await expect(service.status(actor)).resolves.toMatchObject({
      access: true,
      byokFreeUntil: freeUntil.toISOString(),
    });
    await expect(spaceHasModelAccess(prisma, spaceId)).resolves.toBe(true);
    expect(await billingAccountForOrganization(prisma, organizationId)).toBeNull();
  });

  it("loses access when the free period ends", async () => {
    await prisma.modelCreditAccount.update({
      where: { organizationId },
      data: { byokFreeUntil: new Date(Date.now() - 1000) },
    });
    await expect(service.status(actor)).resolves.toMatchObject({
      access: false,
      byokFreeUntil: null,
      freePeriodEnded: true,
    });
    await expect(spaceHasModelAccess(prisma, spaceId)).resolves.toBe(false);
  });

  it("grants access once the plan is paid", async () => {
    const { url } = await service.checkout(actor);
    expect(url).toContain("/byok/");
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    // The free period was this organization's trial.
    expect(provider.byokCheckouts.get(customer)?.trialDays).toBeUndefined();
    provider.completeByokCheckout(customer);
    await service.sync(customer);
    const paid = await service.status(actor);
    expect(paid).toMatchObject({
      access: true,
      funding: "byok",
      state: "active",
      balanceUsd: PLAN_CREDIT_USD,
    });
    await service.selectFunding(actor, "credits");
    await expect(service.status(actor)).resolves.toMatchObject({ access: true, funding: "byok" });
    expect(paid.freePeriodEnded).toBeUndefined();
    await expect(spaceHasModelAccess(prisma, spaceId)).resolves.toBe(true);
    await expect(service.checkout(actor)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("refuses an own-key change when the confirmed amount no longer matches", async () => {
    await expect(
      service.changeTier(actor, "pro", {
        tier: "standard",
        interval: "month",
        state: "active",
        amountCents: 1,
        nextAmountCents: PLANS.pro.monthlyPriceCents,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Your plan changed. Review it and try again.",
    });
    await expect(service.status(actor)).resolves.toMatchObject({ byokTier: "standard" });
  });

  it("keeps showing the price the plan was bought at after the price changes", async () => {
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    const plan = provider.subscriptions.find((subscription) => subscription.byokPlan)!;
    expect(plan.byokPriceCents).toBe(PLANS.standard.monthlyPriceCents);
    // Bought before the price rose.
    plan.byokPriceCents = PLANS.standard.monthlyPriceCents - 500;
    await service.sync(customer);
    await expect(service.status(actor)).resolves.toMatchObject({
      byokPriceCents: PLANS.standard.monthlyPriceCents - 500,
    });
  });

  it("ends the plan at renewal once monthly credits start", async () => {
    await service.purchaseCredits(actor, { amountCents: 2000, monthly: true });
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    provider.completeCreditCheckout(customer);
    await service.sync(customer);
    await expect(service.status(actor)).resolves.toMatchObject({
      funding: "credits",
      monthlyAmountCents: 2000,
    });
    expect(
      provider.subscriptions.find((subscription) => !subscription.creditAmountCents),
    ).toMatchObject({ status: "active", cancelAtPeriodEnd: true });
  });

  it("switches to the plan when its payment syncs, without the checkout return", async () => {
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    for (const subscription of provider.subscriptions) subscription.status = "canceled";
    await service.sync(customer);
    await expect(service.status(actor)).resolves.toMatchObject({
      access: true,
      funding: "credits",
    });
    await expect(service.selectFunding(actor, "byok")).resolves.toMatchObject({
      url: expect.stringContaining("/byok/"),
    });
    await expect(service.status(actor)).resolves.toMatchObject({ funding: "credits" });
    provider.completeByokCheckout(customer);
    await service.sync(customer);
    await expect(service.status(actor)).resolves.toMatchObject({ funding: "byok", access: true });
  });

  it("ends the plan when monthly credits start already set not to renew", async () => {
    await service.purchaseCredits(actor, { amountCents: 2000, monthly: true });
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    provider.completeCreditCheckout(customer);
    provider.subscriptions.at(-1)!.cancelAtPeriodEnd = true;
    await service.sync(customer);
    expect(
      provider.subscriptions.find(
        (subscription) => subscription.byokPlan && subscription.status === "active",
      ),
    ).toMatchObject({ cancelAtPeriodEnd: true });
  });

  it("bills the yearly plan at the yearly price and shows it as yearly", async () => {
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    for (const subscription of provider.subscriptions) subscription.status = "canceled";
    await service.sync(customer);
    await expect(service.status(actor)).resolves.toMatchObject({
      byokPriceCents: PLANS.standard.monthlyPriceCents,
      byokInterval: "month",
      byokAnnualPriceCents: PLANS.standard.annualPriceCents,
    });
    await service.selectFunding(actor, "byok", undefined, "year");
    expect(provider.byokCheckouts.get(customer)).toMatchObject({
      amountCents: PLANS.standard.annualPriceCents,
      interval: "year",
    });
    provider.completeByokCheckout(customer);
    await service.sync(customer);
    await expect(service.status(actor)).resolves.toMatchObject({
      access: true,
      funding: "byok",
      byokPriceCents: PLANS.standard.annualPriceCents,
      byokInterval: "year",
    });
  });

  it("switches a paid monthly plan to yearly, once", async () => {
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    for (const subscription of provider.subscriptions) subscription.status = "canceled";
    await service.sync(customer);
    await service.selectFunding(actor, "byok");
    provider.completeByokCheckout(customer);
    await service.sync(customer);
    await expect(service.status(actor)).resolves.toMatchObject({ byokInterval: "month" });
    // A subscriber on an older, cheaper monthly price would pay more by switching.
    const plan = provider.subscriptions.at(-1)!;
    plan.byokPriceCents = 1000;
    await expect(service.switchToYearly(actor)).rejects.toMatchObject({ code: "CONFLICT" });
    plan.byokPriceCents = PLANS.standard.monthlyPriceCents;
    // An overdue month must not be credited against the year.
    plan.status = "past_due";
    await expect(service.switchToYearly(actor)).rejects.toMatchObject({ code: "CONFLICT" });
    plan.status = "active";
    await service.switchToYearly(actor);
    await expect(service.status(actor)).resolves.toMatchObject({
      access: true,
      byokPriceCents: PLANS.standard.annualPriceCents,
      byokInterval: "year",
    });
    await expect(service.switchToYearly(actor)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("asks to review an old monthly quote after the same yearly switch already happened", async () => {
    await expect(
      service.switchToYearly(actor, {
        tier: "standard",
        interval: "month",
        state: "active",
        amountCents: PLANS.standard.monthlyPriceCents,
        nextAmountCents: PLANS.standard.annualPriceCents!,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Your plan changed. Review it and try again.",
    });
  });

  it("renews a cancelled yearly trial on a monthly plan, and no other subscription", async () => {
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    for (const subscription of provider.subscriptions) subscription.status = "canceled";
    await service.sync(customer);
    await service.selectFunding(actor, "byok", undefined, "year");
    provider.completeByokCheckout(customer);
    const plan = provider.subscriptions.at(-1)!;
    plan.status = "trialing";
    await service.sync(customer);
    // A trial that is not cancelling has nothing to renew.
    await expect(service.renewTrial(actor, "standard", "month")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    plan.cancelAtPeriodEnd = true;
    await service.renewTrial(actor, "standard", "month");
    await expect(service.status(actor)).resolves.toMatchObject({
      state: "trialing",
      cancelAtPeriodEnd: false,
      byokPriceCents: PLANS.standard.monthlyPriceCents,
      byokInterval: "month",
    });
    // A paid plan set to cancel has a paid period to credit, so it resumes in the portal.
    plan.status = "active";
    plan.cancelAtPeriodEnd = true;
    await expect(service.renewTrial(actor, "standard", "year")).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("leaves a cancelled trial unchanged when the chosen renewal quote is stale", async () => {
    const plan = provider.subscriptions.at(-1)!;
    const original = { status: plan.status, cancelAtPeriodEnd: plan.cancelAtPeriodEnd };
    plan.status = "trialing";
    plan.cancelAtPeriodEnd = true;
    try {
      await expect(
        service.renewTrial(actor, "standard", "year", {
          tier: "standard",
          interval: "month",
          state: "trialing",
          amountCents: PLANS.standard.monthlyPriceCents,
          nextAmountCents: PLANS.standard.annualPriceCents! - 1,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "Your plan changed. Review it and try again.",
      });
      expect(plan.cancelAtPeriodEnd).toBe(true);
    } finally {
      Object.assign(plan, original);
      const account = (await billingAccountForOrganization(prisma, organizationId))!;
      await service.sync(account.customerId);
    }
  });

  it("subscribes to a tier and moves between tiers at the same interval", async () => {
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    for (const subscription of provider.subscriptions) subscription.status = "canceled";
    await service.sync(customer);
    await expect(service.status(actor)).resolves.toMatchObject({
      byokTier: "standard",
      byokTiers: (["standard", "pro", "max", "ultra"] as const).map((tier) => ({
        tier,
        monthlyPriceCents: PLANS[tier].monthlyPriceCents,
        annualPriceCents: PLANS[tier].annualPriceCents,
        computerSize: PLANS[tier].computerSize,
        computerHours: sandboxAllowanceHours(PLANS[tier].computerAllowanceCents),
      })),
    });
    await service.checkout(actor, undefined, "year", "pro");
    expect(provider.byokCheckouts.get(customer)).toMatchObject({
      amountCents: PLANS.pro.annualPriceCents,
      interval: "year",
      tier: "pro",
    });
    provider.completeByokCheckout(customer);
    await service.sync(customer);
    await expect(service.status(actor)).resolves.toMatchObject({
      byokTier: "pro",
      byokPriceCents: PLANS.pro.annualPriceCents,
      byokInterval: "year",
    });
    const computer = await prisma.computer.create({
      data: {
        spaceId,
        userId,
        scope: "team",
        scopeKey: `byok-team-${stamp}`,
        homeKey: `byok-home-${stamp}`,
        kind: "boat",
      },
    });
    expect(await planComputerSize(prisma, computer.id)).toBe("standard");
    const sized = createBillingService({
      prisma,
      provider,
      sandbox: { describe: () => ({ id: "boat" }) } as SandboxProvider,
      webOrigin: "https://example.test",
    });
    await expect(sized.computerSizeSetting(actor, "space")).resolves.toEqual({
      savedSize: null,
      size: null,
      available: ["standard", "large"],
      canManage: true,
    });
    await expect(sized.saveComputerSizeSetting(actor, "space", "xlarge")).rejects.toMatchObject({
      message: "Your plan does not include this computer size",
    });
    await sized.saveComputerSizeSetting(actor, "space", "large");
    expect(await planComputerSize(prisma, computer.id)).toBe("large");

    await expect(service.changeTier(actor, "pro")).rejects.toMatchObject({ code: "CONFLICT" });
    await service.changeTier(actor, "max");
    await expect(service.status(actor)).resolves.toMatchObject({
      byokTier: "max",
      byokPriceCents: PLANS.max.annualPriceCents,
      byokInterval: "year",
    });
    expect(await planComputerSize(prisma, computer.id)).toBe("large");
    await sized.saveComputerSizeSetting(actor, "space", "xlarge");
    expect(await planComputerSize(prisma, computer.id)).toBe("xlarge");
    await service.changeTier(actor, "ultra");
    await expect(service.status(actor)).resolves.toMatchObject({
      byokTier: "ultra",
      byokPriceCents: PLANS.ultra.annualPriceCents,
      byokInterval: "year",
    });
    await service.changeTier(actor, "pro");
    await expect(service.status(actor)).resolves.toMatchObject({
      byokTier: "pro",
      byokPriceCents: PLANS.pro.annualPriceCents,
    });
    // Above the new plan's limit, the computer runs at the largest size the plan allows.
    expect(await planComputerSize(prisma, computer.id)).toBe("large");
    await expect(sized.computerSizeSetting(actor, "space")).resolves.toMatchObject({
      size: "large",
      savedSize: "xlarge",
    });

    await service.changeTier(actor, "max");
    expect(await planComputerSize(prisma, computer.id)).toBe("xlarge");

    // Choosing the size a smaller plan held it at keeps it there once the plan grows again.
    await service.changeTier(actor, "pro");
    await sized.saveComputerSizeSetting(actor, "space", "large");
    await service.changeTier(actor, "max");
    expect(await planComputerSize(prisma, computer.id)).toBe("large");
    await sized.saveComputerSizeSetting(actor, "space", null);

    provider.subscriptions.at(-1)!.cancelAtPeriodEnd = true;
    await expect(service.changeTier(actor, "pro")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  // On the Max plan the previous test ends on.
  it("sizes computers by their Space, else their owner's account, once a choice covers them", async () => {
    const sized = createBillingService({
      prisma,
      provider,
      sandbox: { describe: () => ({ id: "boat" }) } as SandboxProvider,
      webOrigin: "https://example.test",
    });
    const { id } = await prisma.computer.upsert({
      where: { scopeKey: `byok-team-${stamp}` },
      create: {
        spaceId,
        userId,
        scope: "team",
        scopeKey: `byok-team-${stamp}`,
        homeKey: `byok-home-${stamp}`,
        kind: "boat",
        size: "large",
      },
      update: { size: "large" },
      select: { id: true },
    });
    // A size chosen for this computer alone outlasts the new settings until one covers it.
    expect(await planComputerSize(prisma, id)).toBe("large");
    // The Space follows its members but shows the size its computer kept for itself.
    await expect(sized.computerSizeSetting(actor, "space")).resolves.toEqual({
      savedSize: null,
      size: "large",
      available: ["standard", "large", "xlarge"],
      canManage: true,
    });

    await sized.saveComputerSizeSetting(actor, "account", "xlarge");
    expect(await planComputerSize(prisma, id)).toBe("xlarge");
    await sized.saveComputerSizeSetting(actor, "space", "standard");
    expect(await planComputerSize(prisma, id)).toBe("standard");
    await sized.saveComputerSizeSetting(actor, "space", null);
    expect(await planComputerSize(prisma, id)).toBe("xlarge");
    await expect(sized.computerSizeSetting(actor, "account")).resolves.toMatchObject({
      savedSize: "xlarge",
      size: "xlarge",
    });
  });

  it("moves to a smaller tier only once this month's computer use fits it", async () => {
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    for (const subscription of provider.subscriptions) subscription.status = "canceled";
    await service.sync(customer);
    await service.checkout(actor, undefined, "month", "max");
    provider.completeByokCheckout(customer);
    provider.subscriptions.at(-1)!.status = "active";
    const metered = createBillingService({
      prisma,
      provider,
      sandbox: { describe: () => ({ id: "fake" }) } as SandboxProvider,
      webOrigin: "https://example.test",
    });
    // $25 of computer time, more than Pro's $20 a month.
    vi.mocked(sandboxAllowance).mockResolvedValue({
      limitMicros: 40_000_000,
      usedMicros: 25_000_000,
      resetsAt: null,
    });
    await expect(metered.changeTier(actor, "pro")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(metered.changeTier(actor, "standard")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    vi.mocked(sandboxAllowance).mockResolvedValue({
      limitMicros: 40_000_000,
      usedMicros: 15_000_000,
      resetsAt: null,
    });
    await metered.changeTier(actor, "pro");
    await expect(metered.status(actor)).resolves.toMatchObject({ byokTier: "pro" });
    vi.mocked(sandboxAllowance).mockResolvedValue(null);
  });

  it("reports what is left of the plan's image and video limits", async () => {
    const withMedia = createBillingService({
      prisma,
      provider,
      mediaGeneration: {
        capabilities: { images: true, video: false, offline: false },
        prices: { imageMicros: 40_000, videoMicros: 0 },
      } as MediaGenerationProvider,
      webOrigin: "https://example.test",
    });
    const configuration = billingConfiguration()!;
    const settings = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
    await prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", modelCreditsEnabled: true },
      update: { modelCreditsEnabled: true },
    });
    try {
      // Without a media limit, images and video spend the plan's credits like any other kind.
      expect(await withMedia.status(actor)).not.toHaveProperty("media");
      vi.stubEnv(
        "BILLING_CONFIGURATION",
        JSON.stringify({
          ...configuration,
          plans: {
            ...configuration.plans,
            pro: { ...configuration.plans.pro, limits: { image: 70, video: 30 } },
          },
        }),
      );
      await expect(withMedia.status(actor)).resolves.toMatchObject({
        byokTier: "pro",
        media: { leftCents: 100, limitCents: 100 },
      });
    } finally {
      if (settings)
        await prisma.deploymentSettings.update({
          where: { id: "default" },
          data: { modelCreditsEnabled: settings.modelCreditsEnabled },
        });
      else await prisma.deploymentSettings.delete({ where: { id: "default" } });
    }
  });
});
