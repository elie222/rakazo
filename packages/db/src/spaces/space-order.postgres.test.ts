import { afterAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem } from "../database/row-security.js";
import { reorderSpacesForMember, spaceMemberOrder } from "./space-order.js";
import { SpaceNotFoundError } from "./spaces.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("Space member order (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `order-user-${suffix}`;
  const otherUserId = `order-other-user-${suffix}`;
  const organizationA = `order-organization-a-${suffix}`;
  const organizationB = `order-organization-b-${suffix}`;
  const spaceA = `order-space-a-${suffix}`;
  const spaceB = `order-space-b-${suffix}`;
  const spaceC = `order-space-c-${suffix}`;
  const spaceD = `order-space-d-${suffix}`;
  const spaceE = `order-space-e-${suffix}`;
  const spaceF = `order-space-f-${suffix}`;
  let system: PrismaClient;
  let close: () => Promise<void>;

  afterAll(async () => {
    if (!system) return;
    await system.organization.deleteMany({
      where: { id: { in: [organizationA, organizationB] } },
    });
    await system.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
    await close();
  });

  it("orders each member's own Spaces, placing only the ones they name", async () => {
    const db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    const base = new Date("2026-01-01T00:00:00.000Z").getTime();
    const at = (minutes: number) => new Date(base + minutes * 60_000);
    await system.user.createMany({
      data: [
        { id: userId, name: "Order User", email: `${userId}@rakazo.test`, emailVerified: false },
        {
          id: otherUserId,
          name: "Other User",
          email: `${otherUserId}@rakazo.test`,
          emailVerified: false,
        },
      ],
    });
    await system.organization.createMany({
      data: [
        { id: organizationA, name: "Org A", slug: organizationA, createdAt: at(0) },
        { id: organizationB, name: "Org B", slug: organizationB, createdAt: at(0) },
      ],
    });
    await system.space.createMany({
      data: [
        { id: spaceA, organizationId: organizationA, name: "A" },
        { id: spaceB, organizationId: organizationA, name: "B" },
        { id: spaceC, organizationId: organizationA, name: "C" },
        { id: spaceD, organizationId: organizationB, name: "D" },
        { id: spaceF, organizationId: organizationA, name: "F" },
      ],
    });
    await system.member.createMany({
      data: [
        {
          id: `order-member-a-${suffix}`,
          organizationId: organizationA,
          userId,
          role: "owner",
          createdAt: at(0),
        },
        {
          id: `order-member-b-${suffix}`,
          organizationId: organizationB,
          userId,
          role: "owner",
          createdAt: at(0),
        },
        {
          id: `order-other-member-${suffix}`,
          organizationId: organizationA,
          userId: otherUserId,
          role: "member",
          createdAt: at(0),
        },
      ],
    });
    await system.spaceMember.createMany({
      data: [
        {
          id: `order-join-a-${suffix}`,
          spaceId: spaceA,
          organizationId: organizationA,
          userId,
          createdAt: at(1),
        },
        {
          id: `order-join-b-${suffix}`,
          spaceId: spaceB,
          organizationId: organizationA,
          userId,
          createdAt: at(2),
        },
        {
          id: `order-join-c-${suffix}`,
          spaceId: spaceC,
          organizationId: organizationA,
          userId,
          createdAt: at(3),
        },
        {
          id: `order-join-d-${suffix}`,
          spaceId: spaceD,
          organizationId: organizationB,
          userId,
          createdAt: at(4),
        },
        {
          id: `order-join-other-${suffix}`,
          spaceId: spaceB,
          organizationId: organizationA,
          userId: otherUserId,
          createdAt: at(2),
        },
      ],
    });
    const orderFor = async (id = userId) =>
      system.spaceMember.findMany({
        where: { userId: id },
        orderBy: spaceMemberOrder,
        select: { spaceId: true, position: true },
      });
    const reorder = (spaceIds: string[]) =>
      runAsSystem("test Space reorder", () =>
        reorderSpacesForMember(db.prisma, { userId, spaceIds }),
      );

    expect(await orderFor()).toEqual([
      { spaceId: spaceA, position: null },
      { spaceId: spaceB, position: null },
      { spaceId: spaceC, position: null },
      { spaceId: spaceD, position: null },
    ]);

    await reorder([spaceC, spaceA]);
    expect(await orderFor()).toEqual([
      { spaceId: spaceC, position: 0 },
      { spaceId: spaceB, position: 1 },
      { spaceId: spaceA, position: 2 },
      { spaceId: spaceD, position: 3 },
    ]);
    expect(await orderFor(otherUserId)).toEqual([{ spaceId: spaceB, position: null }]);

    await system.space.create({
      data: { id: spaceE, organizationId: organizationA, name: "E" },
    });
    await system.spaceMember.create({
      data: {
        id: `order-join-e-${suffix}`,
        spaceId: spaceE,
        organizationId: organizationA,
        userId,
        createdAt: at(5),
      },
    });
    expect((await orderFor()).map(({ spaceId }) => spaceId)).toEqual([
      spaceC,
      spaceB,
      spaceA,
      spaceD,
      spaceE,
    ]);

    const before = await orderFor();
    await expect(reorder([spaceB, spaceF])).rejects.toThrow(SpaceNotFoundError);
    expect(await orderFor()).toEqual(before);
    expect(await orderFor(otherUserId)).toEqual([{ spaceId: spaceB, position: null }]);
  });
});
