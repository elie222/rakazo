import { BillingEmulator } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  billingAccountForOrganization,
  createDb,
  spaceHasModelAccess,
  trialTerms,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createBillingService, TRIAL_DAYS } from "./billing.js";

const dbTests = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
dbTests.each(["desktop", "mobile"] as const)("own-key trial on %s", (client) => {
  const stamp = `${client}-${process.pid}-${Date.now()}`;
  const userId = `trial-owner-${stamp}`,
    organizationId = `trial-org-${stamp}`,
    spaceId = `trial-space-${stamp}`;
  const actor: Actor = {
    userId,
    spaceId,
    email: `trial-${stamp}@rakazo.test`,
    isDeploymentOwner: false,
  };
  const provider = new BillingEmulator({ modelCredits: true, namespace: `trial-${stamp}` });
  let prisma: PrismaClient,
    db: ReturnType<typeof createDb>,
    service: ReturnType<typeof createBillingService>;
  const onCreditsAdded = vi.fn();
  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = asSystem(db.prisma);
    const createdAt = new Date();
    await prisma.user.create({
      data: { id: userId, name: "Demo owner", email: actor.email, emailVerified: false },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Trial fixture", slug: organizationId, createdAt },
    });
    await prisma.space.create({
      data: { id: spaceId, organizationId, name: "Personal", isDefault: true },
    });
    await prisma.member.create({
      data: { id: `member-${stamp}`, organizationId, userId, role: "owner", createdAt },
    });
    service = createBillingService({
      prisma,
      provider,
      webOrigin: "https://example.test",
      onCreditsAdded,
    });
  });
  afterAll(async () => {
    await prisma.organization.delete({ where: { id: organizationId } });
    await prisma.user.delete({ where: { id: userId } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("grants access during the trial", async () => {
    await service.selectFunding(actor, "byok", client);
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    const callback =
      client === "desktop"
        ? "https://example.test/integrations/callback"
        : "https://example.test/api/v1/billing/return?client=mobile";
    expect(provider.byokCheckouts.get(customer)).toMatchObject({
      trialDays: TRIAL_DAYS,
      successUrl: client === "desktop" ? `${callback}?checkout=success` : callback,
      cancelUrl: client === "desktop" ? `${callback}?checkout=cancel` : callback,
    });
    provider.completeByokCheckout(customer);
    await Promise.all([service.syncForActor(actor), service.sync(customer)]);
    expect(onCreditsAdded).toHaveBeenCalledWith(organizationId);
    await expect(service.status(actor)).resolves.toMatchObject({
      access: true,
      funding: "byok",
      balanceUsd: trialTerms()!.includedCreditCents / 100,
      state: "trialing",
      trialEndsAt: expect.any(String),
      trialAvailable: false,
    });
    await expect(service.modelFundingAccess!(actor)).resolves.toMatchObject({
      starterCredits: true,
      creditsAvailable: true,
    });
    await expect(spaceHasModelAccess(prisma, spaceId)).resolves.toBe(true);
  });

  it("offers no second trial after the first one is canceled", async () => {
    const customer = (await billingAccountForOrganization(prisma, organizationId))!.customerId;
    provider.setStatus(customer, "canceled");
    await service.syncForActor(actor);
    await expect(service.status(actor)).resolves.toMatchObject({
      access: false,
      trialAvailable: false,
    });
    await service.selectFunding(actor, "byok");
    expect(provider.byokCheckouts.get(customer)?.trialDays).toBeUndefined();
  });
});
