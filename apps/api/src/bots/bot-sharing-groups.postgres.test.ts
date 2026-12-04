import { randomBytes } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, bootstrapUserSpace, createDb, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { switchBotComputer } = vi.hoisted(() => ({ switchBotComputer: vi.fn() }));
vi.mock("@rakazo/adapters", () => ({
  switchBotComputer,
  expireComputerControl: vi.fn(),
  stopCancelledGroupRuns: vi.fn(),
  wakeRun: vi.fn(),
}));

import { applyBotSharing, assertBotSharingChange, setBotSharing } from "./bot-sharing.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("sharing a bot that is in a group (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const users: string[] = [];
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let sequence = 0;

  async function signup(): Promise<Actor> {
    const userId = `bot-sharing-groups-${++sequence}-${suffix}`;
    users.push(userId);
    const email = `${userId}@rakazo.test`;
    await system.user.create({ data: { id: userId, name: userId, email, emailVerified: false } });
    const { spaceId } = await bootstrapUserSpace(system, { id: userId });
    return { userId, spaceId, email, isDeploymentOwner: false };
  }

  async function bot(actor: Actor, access: "space" | "selected", ownComputer = true) {
    const computer = ownComputer
      ? await system.computer.create({
          data: {
            spaceId: actor.spaceId,
            userId: actor.userId,
            scope: "dedicated",
            scopeKey: `bot-sharing-groups-${++sequence}-${suffix}`,
            homeKey: `bot-sharing-groups-home-${sequence}-${suffix}`,
            kind: "fake",
          },
        })
      : null;
    return system.bot.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name: `Bot ${++sequence}`,
        color: "blue",
        access,
        computerId: computer?.id ?? null,
      },
    });
  }

  function group(actor: Actor, botIds: string[], archived = false) {
    return system.chatGroup.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name: "Standup",
        archivedAt: archived ? new Date() : null,
        members: { create: botIds.map((botId) => ({ botId })) },
      },
    });
  }

  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => undefined,
      (error: unknown) => (error instanceof ClientError ? error.code : error),
    );
  const accessOf = async (botId: string) =>
    (await system.bot.findUniqueOrThrow({ where: { id: botId }, select: { access: true } })).access;

  beforeAll(() => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
  });

  afterAll(async () => {
    if (!db) return;
    await system.organization.deleteMany({
      where: { members: { some: { userId: { in: users } } } },
    });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("refuses narrowing a grouped bot before moving it to a computer of its own", async () => {
    const ada = await signup();
    await runAsTenant(ada, async () => {
      const scout = await bot(ada, "space", false);
      await group(ada, [scout.id, (await bot(ada, "space")).id]);
      const input = { botId: scout.id, mode: "selected" as const, memberIds: [] };

      expect(await refusal(assertBotSharingChange(prisma, ada, input))).toBe("CONFLICT");
      const deps = { prisma } as unknown as Parameters<typeof applyBotSharing>[0];
      expect(await refusal(applyBotSharing(deps, ada, input))).toBe("CONFLICT");
      expect(switchBotComputer).not.toHaveBeenCalled();
    });
  });

  it("refuses narrowing a grouped bot under its row lock and leaves its sharing as it was", async () => {
    const ada = await signup();
    await runAsTenant(ada, async () => {
      const scout = await bot(ada, "space");
      await group(ada, [scout.id, (await bot(ada, "space")).id]);

      expect(
        await refusal(
          setBotSharing(prisma, ada, { botId: scout.id, mode: "selected", memberIds: [] }),
        ),
      ).toBe("CONFLICT");
      expect(await accessOf(scout.id)).toBe("space");
    });
  });

  it("refuses widening a grouped bot to the whole Space", async () => {
    const ada = await signup();
    await runAsTenant(ada, async () => {
      const scout = await bot(ada, "selected");
      await group(ada, [scout.id, (await bot(ada, "selected")).id]);

      expect(
        await refusal(
          setBotSharing(prisma, ada, { botId: scout.id, mode: "space", memberIds: [] }),
        ),
      ).toBe("CONFLICT");
      expect(await accessOf(scout.id)).toBe("selected");
    });
  });

  it("saves a grouped bot's sharing when the people who see it stay the same", async () => {
    const ada = await signup();
    await runAsTenant(ada, async () => {
      const scout = await bot(ada, "selected");
      await group(ada, [scout.id, (await bot(ada, "selected")).id]);

      // Ada made the bot and owns the Space, so choosing her changes nobody's access.
      const same = { botId: scout.id, mode: "selected" as const, memberIds: [ada.userId] };
      await expect(assertBotSharingChange(prisma, ada, same)).resolves.toBeDefined();
      await expect(setBotSharing(prisma, ada, same)).resolves.toBeDefined();
    });
  });

  it("changes a bot's sharing freely when it or its group is archived, or no other bot is active", async () => {
    const ada = await signup();
    await runAsTenant(ada, async () => {
      const archivedGroup = await bot(ada, "space");
      await group(ada, [archivedGroup.id, (await bot(ada, "space")).id], true);
      const loneActive = await bot(ada, "space");
      const gone = await bot(ada, "space");
      await system.bot.update({ where: { id: gone.id }, data: { archivedAt: new Date() } });
      await group(ada, [loneActive.id, gone.id]);
      const archivedSelf = await bot(ada, "space");
      await system.bot.update({ where: { id: archivedSelf.id }, data: { archivedAt: new Date() } });
      await group(ada, [archivedSelf.id, (await bot(ada, "space")).id]);

      for (const scout of [archivedGroup, loneActive, archivedSelf]) {
        await setBotSharing(prisma, ada, { botId: scout.id, mode: "selected", memberIds: [] });
        expect(await accessOf(scout.id)).toBe("selected");
      }
    });
  });
});
