import { BillingEmulator } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { DAY_MS } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createBillingService } from "../billing/billing.js";
import type { CreditCode } from "../billing/credit-codes.js";
import { createAccessGrant, listCreditCodes, revokeAccessGrant } from "./access-grants.js";

const dbTests = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
dbTests("access grants", () => {
  const stamp = `${process.pid}-${Date.now()}`;
  const provider = new BillingEmulator({ modelCredits: true, namespace: `grants-${stamp}` });
  const organizations: string[] = [];
  const users: string[] = [];
  const onCreditsAdded = vi.fn();
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  let service: ReturnType<typeof createBillingService>;
  let admin: Actor;

  async function signUp(name: string, emailVerified = true): Promise<Actor> {
    const id = `grant-${name}-${stamp}`;
    const createdAt = new Date();
    const email = `${id}@rakazo.test`;
    await prisma.user.create({ data: { id, name, email, emailVerified } });
    await prisma.organization.create({ data: { id, name, slug: id, createdAt } });
    await prisma.space.create({
      data: { id, organizationId: id, name: "Personal", isDefault: true },
    });
    await prisma.member.create({
      data: { id, organizationId: id, userId: id, role: "owner", createdAt },
    });
    organizations.push(id);
    users.push(id);
    return { userId: id, spaceId: id, email, isDeploymentOwner: false };
  }

  const emailFor = (name: string) => `grant-${name}-${stamp}@rakazo.test`;
  const grant = (email: string, input: { creditCents?: number; freeMonths?: number }) =>
    createAccessGrant(prisma, admin.userId, { email: email.toUpperCase(), ...input });

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = asSystem(db.prisma);
    service = createBillingService({
      prisma,
      provider,
      webOrigin: "https://example.test",
      onCreditsAdded,
    });
    admin = await signUp("admin");
  });

  afterAll(async () => {
    await prisma.accessGrant.deleteMany({ where: { email: { endsWith: `${stamp}@rakazo.test` } } });
    await prisma.organization.deleteMany({ where: { id: { in: organizations } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("gives credits made out before signup once, to the owner's organization", async () => {
    const created = await grant(emailFor("later"), { creditCents: 5000 });
    expect(created).toMatchObject({
      email: emailFor("later"),
      createdBy: admin.email,
      status: "pending",
    });
    const actor = await signUp("later");
    await service.modelFundingAccess!(actor);
    expect(onCreditsAdded).toHaveBeenLastCalledWith(actor.spaceId);
    await expect(service.status(actor)).resolves.toMatchObject({
      access: true,
      funding: "credits",
      balanceUsd: 50,
    });
    await expect(service.status(actor)).resolves.toMatchObject({ balanceUsd: 50 });
    const row = await prisma.accessGrant.findUniqueOrThrow({ where: { id: created.id } });
    expect(row).toMatchObject({ organizationId: actor.spaceId, appliedAt: expect.any(Date) });
  });

  it("redeems a credit code once per account, up to its limit of accounts", async () => {
    const code = { code: `GIFT-${process.pid}-${Date.now()}`, creditCents: 1000, maxClaims: 2 };
    const first = await signUp("redeem-first");
    await service.redeemCreditCode(first, code);
    expect(onCreditsAdded).toHaveBeenLastCalledWith(first.spaceId);
    await expect(service.status(first)).resolves.toMatchObject({ balanceUsd: 10 });
    await service.redeemCreditCode(await signUp("redeem-second"), code);
    await expect(
      service.redeemCreditCode(await signUp("redeem-third"), code),
    ).rejects.toMatchObject({ code: "CREDIT_CODE_USED_UP" });
    await expect(service.redeemCreditCode(first, code)).rejects.toMatchObject({
      code: "CREDIT_CODE_REDEEMED",
    });
    await expect(service.status(first)).resolves.toMatchObject({ balanceUsd: 10 });
    const unused = {
      code: `UNUSED-${process.pid}-${Date.now()}`,
      creditCents: 2500,
      maxClaims: null,
    };
    await expect(
      listCreditCodes(
        prisma,
        new Map<string, CreditCode>([
          [code.code, code],
          [unused.code, unused],
        ]),
        "https://app.example.test",
      ),
    ).resolves.toEqual([
      {
        code: code.code,
        url: `https://app.example.test/redeem/${code.code}`,
        creditCents: 1000,
        claims: 2,
        maxClaims: 2,
      },
      {
        code: unused.code,
        url: `https://app.example.test/redeem/${unused.code}`,
        creditCents: 2500,
        claims: 0,
        maxClaims: null,
      },
    ]);
  });

  it("asks an unverified account to verify before it redeems a code", async () => {
    const code = {
      code: `VERIFY-${process.pid}-${Date.now()}`,
      creditCents: 1000,
      maxClaims: null,
    };
    await expect(
      service.redeemCreditCode(await signUp("redeem-unverified", false), code),
    ).rejects.toMatchObject({ code: "CREDIT_CODE_EMAIL_UNVERIFIED" });
  });

  it("finishes a redemption that was saved but not applied", async () => {
    const code = { code: `RETRY-${process.pid}-${Date.now()}`, creditCents: 1000, maxClaims: 1 };
    const actor = await signUp("redeem-retry");
    await prisma.accessGrant.create({
      data: {
        email: actor.email,
        code: code.code,
        creditCents: 1000,
        organizationId: actor.spaceId,
      },
    });
    await service.redeemCreditCode(actor, code);
    await expect(service.status(actor)).resolves.toMatchObject({ balanceUsd: 10 });
  });

  it("gives a free own-key period to an existing account", async () => {
    const actor = await signUp("existing");
    await service.status(actor);
    await grant(actor.email, { freeMonths: 2 });
    const status = await service.status(actor);
    expect(status).toMatchObject({ access: true, funding: "byok" });
    expect(new Date(status.byokFreeUntil!).getTime()).toBeGreaterThan(Date.now() + 59 * DAY_MS);
  });

  it("waits for the email to be verified", async () => {
    const actor = await signUp("unverified", false);
    await grant(actor.email, { creditCents: 1000 });
    await expect(service.status(actor)).resolves.toMatchObject({ access: false, balanceUsd: 0 });
    await prisma.user.update({ where: { id: actor.userId }, data: { emailVerified: true } });
    await expect(service.status(actor)).resolves.toMatchObject({ access: true, balanceUsd: 10 });
  });

  it("revokes only grants nobody has received", async () => {
    const revoked = await grant(emailFor("revoked"), { creditCents: 1000 });
    await expect(revokeAccessGrant(prisma, revoked.id)).resolves.toMatchObject({
      status: "revoked",
    });
    const actor = await signUp("revoked");
    await expect(service.status(actor)).resolves.toMatchObject({ balanceUsd: 0 });

    const applied = await grant(actor.email, { creditCents: 1000 });
    await service.status(actor);
    await expect(revokeAccessGrant(prisma, applied.id)).rejects.toThrow("Already applied");
  });

  it("finishes a grant interrupted after it was claimed", async () => {
    const actor = await signUp("interrupted");
    const created = await grant(actor.email, { creditCents: 2500, freeMonths: 1 });
    await prisma.accessGrant.update({
      where: { id: created.id },
      data: { organizationId: actor.spaceId },
    });
    await expect(service.status(actor)).resolves.toMatchObject({ balanceUsd: 25 });
    await expect(service.status(actor)).resolves.toMatchObject({ balanceUsd: 25 });
  });
});
