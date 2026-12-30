import { randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, mcpServerIn, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  organizationServerAccess,
  setOrganizationServerAvailability,
} from "./organization-server-spaces.js";

// The runtime login, so row-level security applies exactly as it does in a deployment.
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("an organization's MCP server in chosen Spaces (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const suffix = randomUUID().slice(0, 8);
  const organizationId = `orgspaces-org-${suffix}`;
  const otherOrganizationId = `orgspaces-other-${suffix}`;
  const admin = `orgspaces-admin-${suffix}`;
  const member = `orgspaces-member-${suffix}`;
  const team = `orgspaces-team-${suffix}`;
  const support = `orgspaces-support-${suffix}`;
  const elsewhere = `orgspaces-elsewhere-${suffix}`;
  const serverId = `orgspaces-server-${suffix}`;
  const actorIn = (spaceId: string, userId: string): Actor => ({
    spaceId,
    userId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  });
  const set = (actor: Actor, availability: { allSpaces: boolean; spaceIds: string[] }) =>
    runAsTenant(actor, () =>
      setOrganizationServerAvailability(prisma, actor, { id: serverId, ...availability }),
    );
  const reaches = (spaceId: string, userId: string) =>
    runAsTenant({ spaceId, userId }, async () =>
      Boolean(
        await prisma.mcpServer.findFirst({
          where: { id: serverId, ...mcpServerIn({ spaceId, userId }) },
        }),
      ),
    );

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    await runAsSystem("organization server Spaces fixture", async () => {
      for (const id of [organizationId, otherOrganizationId])
        await prisma.organization.create({
          data: { id, name: id, slug: id, createdAt: new Date() },
        });
      await prisma.space.create({
        data: { id: team, organizationId, name: "Team", isDefault: true },
      });
      await prisma.space.create({ data: { id: support, organizationId, name: "Support" } });
      await prisma.space.create({
        data: { id: elsewhere, organizationId: otherOrganizationId, name: "Elsewhere" },
      });
      for (const [userId, role] of [
        [admin, "admin"],
        [member, "member"],
      ] as const) {
        await prisma.user.create({
          data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: false },
        });
        await prisma.member.create({
          data: { id: `${userId}-m`, organizationId, userId, role, createdAt: new Date() },
        });
      }
      await prisma.mcpServer.create({
        data: {
          id: serverId,
          organizationId,
          slug: "orders",
          name: "Orders",
          transport: "streamable_http",
          endpoint: "https://orders.example.test/mcp",
          allBots: true,
        },
      });
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await runAsSystem("organization server Spaces fixture", async () => {
      await prisma.organization.deleteMany({
        where: { id: { in: [organizationId, otherOrganizationId] } },
      });
      await prisma.user.deleteMany({ where: { id: { in: [admin, member] } } });
    });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("is changed by the organization's admins alone, within its Spaces", async () => {
    await expect(
      set(actorIn(team, member), { allSpaces: false, spaceIds: [support] }),
    ).rejects.toMatchObject({ name: "OrganizationAdminRequiredError" });
    await expect(
      set(actorIn(team, admin), { allSpaces: false, spaceIds: [elsewhere] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await reaches(team, member)).toBe(true);
  });

  it("reaches only the chosen Spaces until every Space is chosen again", async () => {
    // Leaving out the Space the admin acts from is allowed, though it hides the server there.
    expect(await set(actorIn(team, admin), { allSpaces: false, spaceIds: [support] })).toEqual({
      organizationId,
      availability: { allSpaces: false, spaceIds: [support] },
    });
    expect(await reaches(support, member)).toBe(true);
    expect(await reaches(team, member)).toBe(false);
    expect(await reaches(team, admin)).toBe(false);
    const access = (actor: Actor) =>
      runAsTenant(actor, () => organizationServerAccess(prisma, actor));
    expect(await access(actorIn(team, member))).toEqual({ spaces: [], servers: [] });
    expect(await access(actorIn(team, admin))).toEqual({
      spaces: [
        { id: support, name: "Support" },
        { id: team, name: "Team" },
      ],
      servers: [
        { id: serverId, name: "Orders", availability: { allSpaces: false, spaceIds: [support] } },
      ],
    });
    await runAsSystem("delete the last selected Space", () =>
      prisma.space.delete({ where: { id: support } }),
    );
    expect(await reaches(team, admin)).toBe(false);
    expect((await access(actorIn(team, admin))).servers[0]?.availability).toEqual({
      allSpaces: false,
      spaceIds: [],
    });
    await set(actorIn(team, admin), { allSpaces: true, spaceIds: [team] });
    expect(await reaches(team, member)).toBe(true);
  });
});
