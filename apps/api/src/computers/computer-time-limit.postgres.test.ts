import { randomUUID } from "node:crypto";
import type { SandboxProvider } from "@rakazo/adapter-kit";
import {
  asSystem,
  createDb,
  creditAccount,
  reconcileCreditPurchase,
  runAsTenant,
} from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { computerTimeLimit } from "./computer-time-limit.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

describePostgres("computer time limit (PostgreSQL)", () => {
  it("shows what a stopped computer's credits allow only when that can start it", async () => {
    const db = createDb(process.env.DATABASE_URL!);
    const prisma = asSystem(db.prisma);
    const organizationId = `computer-time-limit-${randomUUID()}`;
    const spaceId = `${organizationId}-space`;
    const userId = `${organizationId}-user`;
    const settings = await prisma.deploymentSettings.findUnique({ where: { id: "default" } });
    await prisma.deploymentSettings.upsert({
      where: { id: "default" },
      create: { id: "default", modelCreditsEnabled: true },
      update: { modelCreditsEnabled: true },
    });
    try {
      await prisma.organization.create({
        data: {
          id: organizationId,
          name: "Fixture",
          slug: organizationId,
          createdAt: new Date(),
        },
      });
      await prisma.user.create({
        data: { id: userId, name: "Fixture", email: `${userId}@example.test` },
      });
      // The Space's size is what its computers start at next, whatever size they are stored with.
      await prisma.space.create({
        data: { id: spaceId, organizationId, name: "Fixture", computerSize: "xlarge" },
      });
      await creditAccount(prisma, organizationId);
      await prisma.modelCreditAccount.update({
        where: { organizationId },
        data: {
          mode: "byok",
          freeByokTiers: { create: { tier: "max", expiresAt: new Date("2100-01-01") } },
        },
      });
      const computer = await prisma.computer.create({
        data: {
          spaceId,
          userId,
          scope: "team",
          scopeKey: `${organizationId}-team`,
          homeKey: `${organizationId}-home`,
          kind: "boat",
          state: "stopped",
          size: "standard",
        },
      });
      const buy = (cents: number) =>
        reconcileCreditPurchase(prisma, organizationId, { id: randomUUID(), amountCents: cents });
      const sandbox = { billsWhileRunning: () => true } as unknown as SandboxProvider;
      const actor = { spaceId, userId };
      const limit = () =>
        runAsTenant(actor, () =>
          computerTimeLimit({ prisma: db.prisma, sandbox }, actor, computer),
        );

      // A cent funds under three minutes of the largest size, short of the five a start needs.
      await buy(1);
      await expect(limit()).resolves.toEqual({});

      await buy(1);
      await expect(limit()).resolves.toEqual({ availableSeconds: 359 });
    } finally {
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: userId } });
      if (settings)
        await prisma.deploymentSettings.update({
          where: { id: "default" },
          data: { modelCreditsEnabled: settings.modelCreditsEnabled },
        });
      else await prisma.deploymentSettings.delete({ where: { id: "default" } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });
});
