import { randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, createThreadEvents } from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

// The runtime login applies row-level security as a deployment does; the owner login seeds.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("who may delete or clear a group chat (API, PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const organizationId = `group-rights-org-${suffix}`;
  const spaceId = `group-rights-space-${suffix}`;
  const otherSpaceId = `group-rights-other-${suffix}`;
  const spaceOwner = `group-rights-owner-${suffix}`;
  const creator = `group-rights-creator-${suffix}`;
  const member = `group-rights-member-${suffix}`;
  const botIds = [`group-rights-a-${suffix}`, `group-rights-b-${suffix}`];
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;

  const as = (userId: string, inSpace = spaceId) => {
    const actor: Actor = {
      spaceId: inSpace,
      userId,
      email: `${userId}@rakazo.test`,
      isDeploymentOwner: false,
    };
    return createRouterClient(
      createRouter({
        prisma: app.prisma,
        env: {},
        events: createThreadEvents(app.prisma),
        memory: new MarkdownMemoryStore(app.prisma),
        jobs: { cancel: vi.fn() },
        artifacts: { remove: vi.fn(async () => undefined) },
        memoryProviders: { resolve: vi.fn(async () => null) },
      } as unknown as RouterDeps),
      { context: { actor } },
    );
  };
  const canDelete = async (userId: string, groupId: string) => {
    const here = (await as(userId).groups.list()).find((group) => group.id === groupId);
    // The same group as listed while another Space is open.
    const elsewhere = (await as(userId, otherSpaceId).spaces.list()).spaces
      .find((space) => space.id === spaceId)
      ?.groups.find((group) => group.id === groupId);
    expect(elsewhere?.canDelete).toBe(here?.canDelete);
    return here?.canDelete;
  };

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    system = asSystem(owner.prisma);
    const createdAt = new Date();
    await system.organization.create({
      data: { id: organizationId, name: "Team", slug: organizationId, createdAt },
    });
    await system.space.create({ data: { id: spaceId, organizationId, name: "Team" } });
    await system.space.create({ data: { id: otherSpaceId, organizationId, name: "Other" } });
    for (const [userId, role] of [
      [spaceOwner, "owner"],
      [creator, "member"],
      [member, "member"],
    ] as const) {
      await system.user.create({
        data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: true },
      });
      await system.member.create({
        data: { id: `${userId}-member`, organizationId, userId, role, createdAt },
      });
      for (const [id, space] of [
        [`${userId}-space`, spaceId],
        [`${userId}-other`, otherSpaceId],
      ]) {
        await system.spaceMember.upsert({
          where: { spaceId_userId: { spaceId: space!, userId } },
          create: { id: id!, spaceId: space!, organizationId, userId, role, createdAt },
          update: { role },
        });
      }
    }
    for (const id of botIds) {
      await system.bot.create({
        data: { id, spaceId, userId: spaceOwner, name: id, color: "#000", access: "space" },
      });
      await system.thread.create({ data: { spaceId, botId: id, userId: spaceOwner } });
    }
  });

  afterAll(async () => {
    if (!owner) return;
    await system.space.deleteMany({ where: { id: { in: [spaceId, otherSpaceId] } } });
    await system.user.deleteMany({ where: { id: { in: [spaceOwner, creator, member] } } });
    await system.organization.deleteMany({ where: { id: organizationId } });
    await owner.prisma.$disconnect();
    await owner.pool.end();
    await app.prisma.$disconnect();
    await app.pool.end();
  });

  it("refuses a member who didn't create the group, and lets its creator delete or clear it", async () => {
    const group = await as(creator).groups.create({ name: "Launch", botIds });
    expect(await canDelete(member, group.id)).toBe(false);
    expect(await canDelete(creator, group.id)).toBe(true);

    await expect(as(member).threads.clear({ groupId: group.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(as(member).groups.remove({ groupId: group.id })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    // Renaming stays open to every member.
    await as(member).groups.update({ groupId: group.id, name: "Launch plan" });

    await as(creator).threads.clear({ groupId: group.id });
    await as(creator).groups.remove({ groupId: group.id });
    expect(await system.chatGroup.findUnique({ where: { id: group.id } })).toBeNull();
  });

  it("lets a Space owner delete or clear a group someone else created", async () => {
    const group = await as(creator).groups.create({ name: "Support", botIds });
    expect(await canDelete(spaceOwner, group.id)).toBe(true);

    await as(spaceOwner).threads.clear({ groupId: group.id });
    await as(spaceOwner).groups.remove({ groupId: group.id });
    expect(await system.chatGroup.findUnique({ where: { id: group.id } })).toBeNull();
  });
});
