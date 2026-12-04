import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapUserSpace } from "../account/bootstrap-user.js";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem } from "../database/row-security.js";
import { createGroupRepos } from "../spaces/groups.js";
import { createRepos } from "./bot-repository.js";
import {
  audienceCovered,
  botVisibleWhere,
  canSeeBot,
  canSeeGroup,
  groupVisibleWhere,
  sameAudience,
  sameAudienceWhere,
  ticketVisibleWhere,
} from "./bot-visibility.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("per-bot visibility and audience parity (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const users: string[] = [];
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let seq = 0;

  async function createUser() {
    const id = `vis-${++seq}-${suffix}`;
    users.push(id);
    await system.user.create({
      data: { id, name: id, email: `${id}@rakazo.test`, emailVerified: false },
    });
    return id;
  }

  beforeAll(() => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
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

  it("enforces bot, group, ticket visibility and audience checks across owners, creator, chosen, and excluded members", async () => {
    const owner = await createUser();
    const creator = await createUser();
    const alice = await createUser();
    const bob = await createUser();
    const { spaceId } = await bootstrapUserSpace(system, { id: owner });
    const { organizationId } = await system.space.findUniqueOrThrow({
      where: { id: spaceId },
      select: { organizationId: true },
    });
    const now = new Date();
    await system.spaceMember.createMany({
      data: [
        {
          id: `sm-c-${suffix}`,
          spaceId,
          organizationId,
          userId: creator,
          role: "member",
          createdAt: now,
        },
        {
          id: `sm-a-${suffix}`,
          spaceId,
          organizationId,
          userId: alice,
          role: "member",
          createdAt: now,
        },
        {
          id: `sm-b-${suffix}`,
          spaceId,
          organizationId,
          userId: bob,
          role: "member",
          createdAt: now,
        },
      ],
    });

    const spaceBot = await system.bot.create({
      data: { spaceId, userId: creator, name: "SpaceBot", color: "blue", access: "space" },
    });
    const restrictedA = await system.bot.create({
      data: {
        spaceId,
        userId: creator,
        name: "RestrictedA",
        color: "green",
        access: "selected",
        members: { create: [{ spaceId, userId: alice }] },
      },
    });
    const restrictedB = await system.bot.create({
      data: {
        spaceId,
        userId: creator,
        name: "RestrictedB",
        color: "amber",
        access: "selected",
        members: { create: [{ spaceId, userId: alice }] },
      },
    });
    const restrictedBobOnly = await system.bot.create({
      data: {
        spaceId,
        userId: creator,
        name: "RestrictedBob",
        color: "purple",
        access: "selected",
        members: { create: [{ spaceId, userId: bob }] },
      },
    });

    // Visibility matrix: owner, creator, and alice see restrictedA; bob does not.
    await expect(canSeeBot(system, { spaceId, userId: owner }, restrictedA.id)).resolves.toBe(true);
    await expect(canSeeBot(system, { spaceId, userId: creator }, restrictedA.id)).resolves.toBe(
      true,
    );
    await expect(canSeeBot(system, { spaceId, userId: alice }, restrictedA.id)).resolves.toBe(true);
    await expect(canSeeBot(system, { spaceId, userId: bob }, restrictedA.id)).resolves.toBe(false);
    await expect(canSeeBot(system, { spaceId, userId: bob }, spaceBot.id)).resolves.toBe(true);

    // Group containing a restricted bot is hidden from bob, visible to alice and owner.
    const group = await system.chatGroup.create({
      data: {
        spaceId,
        userId: creator,
        name: "Mixed",
        members: { create: [{ botId: spaceBot.id }, { botId: restrictedA.id }] },
      },
    });
    await expect(canSeeGroup(system, { spaceId, userId: alice }, group.id)).resolves.toBe(true);
    await expect(canSeeGroup(system, { spaceId, userId: owner }, group.id)).resolves.toBe(true);
    await expect(canSeeGroup(system, { spaceId, userId: bob }, group.id)).resolves.toBe(false);

    const bobGroups = await system.chatGroup.findMany({
      where: { spaceId, ...groupVisibleWhere(bob) },
      select: { id: true },
    });
    expect(bobGroups).toEqual([]);

    // Tickets assigned to restrictedA are hidden from bob; unassigned tickets stay visible.
    const board = await system.board.create({
      data: { spaceId, name: "Board", ticketPrefix: "VIS" },
    });
    const tHidden = await system.ticket.create({
      data: {
        boardId: board.id,
        spaceId,
        number: 1,
        title: "Secret task",
        assigneeBotId: restrictedA.id,
        createdByUserId: creator,
      },
    });
    const tOpen = await system.ticket.create({
      data: {
        boardId: board.id,
        spaceId,
        number: 2,
        title: "Open task",
        assigneeBotId: null,
        createdByUserId: creator,
      },
    });
    const bobTickets = await system.ticket.findMany({
      where: { spaceId, ...ticketVisibleWhere(bob) },
      select: { id: true },
    });
    expect(bobTickets.map((t) => t.id)).toEqual([tOpen.id]);
    const aliceTickets = await system.ticket.findMany({
      where: { spaceId, ...ticketVisibleWhere(alice) },
      select: { id: true },
    });
    expect(aliceTickets.map((t) => t.id).sort()).toEqual([tHidden.id, tOpen.id].sort());

    // sameAudience / sameAudienceWhere / audienceCovered SQL semantics.
    await expect(sameAudience(system, [restrictedA.id], restrictedB.id)).resolves.toBe(true);
    await expect(sameAudience(system, [restrictedA.id], restrictedBobOnly.id)).resolves.toBe(false);
    await expect(sameAudience(system, [restrictedA.id], spaceBot.id)).resolves.toBe(false);
    await expect(audienceCovered(system, restrictedA.id, spaceBot.id)).resolves.toBe(true);
    await expect(audienceCovered(system, spaceBot.id, restrictedA.id)).resolves.toBe(false);

    const matchingPeers = await system.bot.findMany({
      where: {
        spaceId,
        ...botVisibleWhere(alice),
        ...(await sameAudienceWhere(system, restrictedA.id)),
      },
      select: { id: true },
    });
    expect(matchingPeers.map((b) => b.id).sort()).toEqual([restrictedA.id, restrictedB.id].sort());

    // Composite FK cascade: removing alice from space_members deletes her bot_members row.
    await system.spaceMember.delete({
      where: { spaceId_userId: { spaceId, userId: alice } },
    });
    const remaining = await system.botMember.findMany({ where: { botId: restrictedA.id } });
    expect(remaining).toEqual([]);
  });

  it("keeps a group's bots on one audience and gives a chosen person's copy only to them", async () => {
    const owner = await createUser();
    const creator = await createUser();
    const alice = await createUser();
    const { spaceId } = await bootstrapUserSpace(system, { id: owner });
    const { organizationId } = await system.space.findUniqueOrThrow({
      where: { id: spaceId },
      select: { organizationId: true },
    });
    await system.spaceMember.createMany({
      data: [creator, alice].map((userId) => ({
        id: `sm-${userId}`,
        spaceId,
        organizationId,
        userId,
        role: "member",
        createdAt: new Date(),
      })),
    });
    const spaceBot = (name: string) =>
      system.bot.create({
        data: { spaceId, userId: creator, name, color: "blue", access: "space" },
      });
    const [ada, ben, cy] = [await spaceBot("Ada"), await spaceBot("Ben"), await spaceBot("Cy")];
    const restricted = await system.bot.create({
      data: {
        spaceId,
        userId: creator,
        name: "Private",
        color: "green",
        access: "selected",
        members: { create: [{ spaceId, userId: alice }] },
      },
    });
    const actorOf = (userId: string) => ({
      userId,
      spaceId,
      email: `${userId}@rakazo.test`,
      isDeploymentOwner: false,
    });
    const groups = createGroupRepos(system);
    const sameAudienceOnly = "Bots in a group must be shared with the same people";

    await expect(
      groups.createGroup(actorOf(creator), { name: "Mixed", botIds: [ada.id, restricted.id] }),
    ).rejects.toThrow(sameAudienceOnly);
    const crew = await groups.createGroup(actorOf(creator), {
      name: "Crew",
      botIds: [ada.id, ben.id],
    });
    await expect(
      groups.updateGroup(actorOf(creator), {
        groupId: crew.id,
        botIds: [ada.id, ben.id, restricted.id],
      }),
    ).rejects.toThrow(sameAudienceOnly);
    await expect(
      groups.updateGroup(actorOf(creator), { groupId: crew.id, botIds: [restricted.id, cy.id] }),
    ).rejects.toThrow(sameAudienceOnly);

    const copy = await createRepos(system).createBot(actorOf(alice), {
      name: "Private copy",
      description: "",
      instructions: "",
      notifyOnFinish: true,
      inheritSharingFrom: restricted.id,
    });
    await expect(
      system.bot.findUniqueOrThrow({
        where: { id: copy.id },
        select: { access: true, members: { select: { userId: true } } },
      }),
    ).resolves.toEqual({ access: "selected", members: [] });
  });
});
