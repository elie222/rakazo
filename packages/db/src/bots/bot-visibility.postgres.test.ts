import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsTenant } from "../database/row-security.js";
import { IsolationError } from "../database/scope.js";
import { createRepos } from "./bot-repository.js";
import { audienceCovered, sameAudience, sameAudienceWhere } from "./bot-visibility.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

type Identity = { userId: string; spaceId: string };

describePostgres("bots shared with chosen people (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `bot-visibility-organization-${suffix}`;
  const spaceId = `bot-visibility-space-${suffix}`;
  const otherSpaceId = `bot-visibility-other-space-${suffix}`;
  const owner: Identity = { userId: `bot-visibility-owner-${suffix}`, spaceId };
  const creator: Identity = { userId: `bot-visibility-creator-${suffix}`, spaceId };
  const chosen: Identity = { userId: `bot-visibility-chosen-${suffix}`, spaceId };
  const other: Identity = { userId: `bot-visibility-other-${suffix}`, spaceId };
  const people = [owner, creator, chosen, other];
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let botId = "";
  let firstId = "";
  let hiddenId = "";
  let lastId = "";

  const actorFor = (person: Identity) => ({
    userId: person.userId,
    spaceId: person.spaceId,
    email: `${person.userId}@rakazo.test`,
    isDeploymentOwner: false,
  });
  const listed = (person: Identity) => createRepos(prisma).listBots(actorFor(person));

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    const createdAt = new Date();
    const system = asSystem(prisma);
    await system.organization.create({
      data: { id: organizationId, name: "Bot visibility", slug: organizationId, createdAt },
    });
    for (const person of people) {
      await system.user.create({
        data: {
          id: person.userId,
          name: person.userId,
          email: `${person.userId}@rakazo.test`,
          emailVerified: false,
        },
      });
      await system.member.create({
        data: {
          id: `${person.userId}-member`,
          organizationId,
          userId: person.userId,
          role: person === owner ? "owner" : "member",
          createdAt,
        },
      });
    }
    await system.space.create({
      data: { id: spaceId, organizationId, name: "Bot visibility", createdByUserId: owner.userId },
    });
    for (const person of people) {
      await system.spaceMember.create({
        data: {
          id: `${person.userId}-space-member`,
          spaceId,
          organizationId,
          userId: person.userId,
          role: person === owner ? "owner" : "member",
          createdAt,
        },
      });
    }
    const bot = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Private helper",
        description: "",
        instructions: "",
        notifyOnFinish: true,
      }),
    );
    botId = bot.id;
    const ordered = await Promise.all(
      ["First", "Hidden", "Last"].map((name, position) =>
        runAsTenant(creator, () =>
          createRepos(prisma).createBot(actorFor(creator), {
            name,
            description: "",
            instructions: "",
            notifyOnFinish: true,
          }),
        ).then((created) => ({ created, position })),
      ),
    );
    firstId = ordered[0]!.created.id;
    hiddenId = ordered[1]!.created.id;
    lastId = ordered[2]!.created.id;
    for (const { created, position } of ordered) {
      await system.bot.update({ where: { id: created.id }, data: { position } });
    }
    await system.bot.update({ where: { id: hiddenId }, data: { access: "selected" } });
    await system.bot.update({ where: { id: botId }, data: { position: 3 } });
    await system.botMember.create({ data: { botId: hiddenId, spaceId, userId: chosen.userId } });
    await system.space.create({
      data: {
        id: otherSpaceId,
        organizationId,
        name: "Other space",
        createdByUserId: owner.userId,
      },
    });
    await system.bot.create({
      data: {
        id: `bot-visibility-elsewhere-${suffix}`,
        spaceId: otherSpaceId,
        userId: creator.userId,
        name: "Elsewhere",
        color: "#123456",
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await asSystem(prisma).space.deleteMany({ where: { id: otherSpaceId } });
    await asSystem(prisma).organization.deleteMany({ where: { id: organizationId } });
    await asSystem(prisma).user.deleteMany({ where: { id: { in: people.map((p) => p.userId) } } });
    await close?.();
  });

  it("is visible to the whole Space by default", async () => {
    for (const person of people) {
      const bots = await runAsTenant(person, () => listed(person));
      expect(
        bots.map((bot) => bot.id),
        person.userId,
      ).toContain(botId);
    }
  });

  it("does not accept a grant whose bot belongs to another Space", async () => {
    await expect(
      asSystem(prisma).botMember.create({
        data: {
          botId: `bot-visibility-elsewhere-${suffix}`,
          spaceId,
          userId: chosen.userId,
        },
      }),
    ).rejects.toMatchObject({ code: "P2003" });
  });

  it("reorders only the bots a person can see, leaving hidden slots in place", async () => {
    await runAsTenant(other, () =>
      createRepos(prisma).reorderBots(actorFor(other), [lastId, firstId, botId]),
    );
    const rows = await asSystem(prisma).bot.findMany({
      where: { id: { in: [botId, firstId, hiddenId, lastId] } },
      select: { id: true, position: true },
    });
    const position = new Map(rows.map((row) => [row.id, row.position]));
    expect(position.get(lastId)).toBe(0);
    expect(position.get(hiddenId)).toBe(1);
    expect(position.get(firstId)).toBe(2);
    expect(position.get(botId)).toBe(3);
  });

  it("hides a selected bot from everyone not named on it", async () => {
    await asSystem(prisma).bot.update({ where: { id: botId }, data: { access: "selected" } });
    await asSystem(prisma).botMember.create({
      data: { botId, spaceId, userId: chosen.userId },
    });

    for (const person of [creator, chosen, owner]) {
      const bots = await runAsTenant(person, () => listed(person));
      expect(
        bots.map((bot) => bot.id),
        person.userId,
      ).toContain(botId);
      await expect(
        runAsTenant(person, () => createRepos(prisma).getBot(actorFor(person), botId)),
      ).resolves.toMatchObject({ id: botId });
    }

    const visible = await runAsTenant(other, () => listed(other));
    expect(visible.map((bot) => bot.id)).not.toContain(botId);
    expect(visible.map((bot) => bot.id)).not.toContain(hiddenId);
    await expect(
      runAsTenant(other, () => createRepos(prisma).getBot(actorFor(other), botId)),
    ).rejects.toBeInstanceOf(IsolationError);
  });

  it("matches bots by the exact people who see them", async () => {
    const system = asSystem(prisma);
    // botId and hiddenId are both shared with chosen; firstId with the whole Space.
    expect(await audienceCovered(system, botId, firstId)).toBe(true);
    expect(await audienceCovered(system, firstId, botId)).toBe(false);
    expect(await sameAudience(system, [botId], hiddenId)).toBe(true);
    expect(await sameAudience(system, [botId], firstId)).toBe(false);
    const matching = async (source: string) =>
      (
        await system.bot.findMany({
          where: { spaceId, ...(await sameAudienceWhere(system, source)) },
          select: { id: true },
        })
      ).map((bot) => bot.id);
    expect(await matching(firstId)).not.toContain(botId);
    expect(await matching(botId)).toContain(hiddenId);
    expect(await matching(botId)).not.toContain(firstId);
  });

  it("still hides an archived selected bot from people not named on it", async () => {
    await asSystem(prisma).bot.update({
      where: { id: botId },
      data: { archivedAt: new Date() },
    });
    await expect(
      runAsTenant(other, () => createRepos(prisma).listBots(actorFor(other), { archived: true })),
    ).resolves.toEqual([]);
    await expect(
      runAsTenant(chosen, () => createRepos(prisma).listBots(actorFor(chosen), { archived: true })),
    ).resolves.toHaveLength(1);
  });
});
