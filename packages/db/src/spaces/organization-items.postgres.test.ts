import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { runAsSystem, runAsTenant } from "../database/row-security.js";
import { assertNameFreeWhereAvailable } from "./name-claims.js";
import {
  connectionIn,
  connectionListIn,
  managedOrganizationId,
  mcpServerIn,
  organizationModelConnectionIn,
  organizationServerAt,
  personalOrOrganizationItemIn,
  personalOrOrganizationItemListIn,
  serverSecretIn,
} from "./organization-items.js";

// The runtime login, so row-level security applies exactly as it does in a deployment.
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("an organization's MCP servers (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const suffix = randomUUID().slice(0, 8);
  const organizationId = `orgmcp-org-${suffix}`;
  const otherOrganizationId = `orgmcp-other-${suffix}`;
  const admin = `orgmcp-admin-${suffix}`;
  const member = `orgmcp-member-${suffix}`;
  const guest = `orgmcp-guest-${suffix}`;
  const outsider = `orgmcp-outsider-${suffix}`;
  const team = `orgmcp-team-${suffix}`;
  const memberOwn = `orgmcp-mine-${suffix}`;
  const outsiderSpace = `orgmcp-outside-${suffix}`;
  const serverId = `orgmcp-server-${suffix}`;
  const secretId = `orgmcp-secret-${suffix}`;

  const reachable = (spaceId: string, userId: string) =>
    runAsTenant({ spaceId, userId }, async () => ({
      // What the database itself lets this tenant read, with no app filter.
      rows: (await prisma.mcpServer.findMany({ where: { id: serverId } })).length,
      secrets: (await prisma.secret.findMany({ where: { id: secretId } })).length,
      servers: (
        await prisma.mcpServer.findMany({
          where: { id: serverId, ...mcpServerIn({ spaceId, userId }) },
        })
      ).length,
      serverSecrets: (
        await prisma.secret.findMany({
          where: { id: secretId, ...serverSecretIn({ spaceId, userId }) },
        })
      ).length,
    }));

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    await runAsSystem("organization MCP fixture", async () => {
      for (const [id, defaultSpace] of [
        [organizationId, team],
        [otherOrganizationId, outsiderSpace],
      ] as const) {
        await prisma.organization.create({
          data: { id, name: id, slug: id, createdAt: new Date() },
        });
        await prisma.space.create({
          data: { id: defaultSpace, organizationId: id, name: "Team", isDefault: true },
        });
      }
      await prisma.space.create({
        data: { id: memberOwn, organizationId, name: "Personal" },
      });
      for (const [userId, orgId, role] of [
        [admin, organizationId, "admin"],
        [member, organizationId, "member"],
        [guest, organizationId, "guest"],
        [outsider, otherOrganizationId, "owner"],
      ] as const) {
        await prisma.user.create({
          data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: false },
        });
        await prisma.member.create({
          data: { id: `${userId}-m`, organizationId: orgId, userId, role, createdAt: new Date() },
        });
      }
      await prisma.member.create({
        data: {
          id: `${member}-other`,
          organizationId: otherOrganizationId,
          userId: member,
          role: "member",
          createdAt: new Date(),
        },
      });
      for (const [userId, spaceId] of [
        [member, memberOwn],
        [guest, team],
      ] as const)
        await prisma.spaceMember.upsert({
          where: { spaceId_userId: { spaceId, userId } },
          create: {
            id: `${userId}-${spaceId}`,
            organizationId,
            spaceId,
            userId,
            createdAt: new Date(),
          },
          update: {},
        });
      await prisma.secret.create({
        data: { id: secretId, organizationId, kind: "mcp", ciphertext: "sealed" },
      });
      await prisma.mcpServer.create({
        data: {
          id: serverId,
          organizationId,
          slug: "tracker",
          name: "Tracker",
          transport: "streamable_http",
          endpoint: "https://tracker.example.test/mcp",
          secretId,
          allBots: true,
        },
      });
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await runAsSystem("organization MCP fixture", async () => {
      await prisma.organization.deleteMany({
        where: { id: { in: [organizationId, otherOrganizationId] } },
      });
      await prisma.user.deleteMany({ where: { id: { in: [admin, member, guest, outsider] } } });
    });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("reaches every member's agents, with its credential, in each of its Spaces", async () => {
    const everything = { rows: 1, secrets: 1, servers: 1, serverSecrets: 1 };
    expect(await reachable(team, admin)).toEqual(everything);
    expect(await reachable(memberOwn, member)).toEqual(everything);
  });

  it("never reaches a guest or another organization", async () => {
    const nothing = { rows: 0, secrets: 0, servers: 0, serverSecrets: 0 };
    expect(await reachable(team, guest)).toEqual(nothing);
    expect(await reachable(outsiderSpace, outsider)).toEqual(nothing);
  });

  it("authorizes an organization model only for the selecting Space member", async () => {
    await runAsSystem("organization model fixture", async () => {
      const connection = await prisma.organizationModelConnection.create({
        data: {
          organizationId,
          provider: "example-provider",
          modelId: "example-model",
          label: "Team model",
          secretId: "fixture",
          ciphertext: "sealed",
        },
      });
      await prisma.spaceMember.update({
        where: { spaceId_userId: { spaceId: memberOwn, userId: member } },
        data: { organizationModelConnectionId: connection.id },
      });
      const resolve = (spaceId: string, userId: string) =>
        prisma.organizationModelConnection.findFirst({
          where: {
            id: connection.id,
            ...organizationModelConnectionIn({ spaceId, userId }, connection.id),
          },
          select: { id: true },
        });
      expect(await resolve(memberOwn, member)).toEqual({ id: connection.id });
      expect(await resolve(team, member)).toBeNull();
      expect(await resolve(team, guest)).toBeNull();
      expect(await resolve(outsiderSpace, outsider)).toBeNull();
      await prisma.member.updateMany({
        where: { userId: member, organizationId },
        data: { role: "guest" },
      });
      try {
        expect(await resolve(memberOwn, member)).toBeNull();
      } finally {
        await prisma.member.updateMany({
          where: { userId: member, organizationId },
          data: { role: "member" },
        });
      }
    });
  });

  it("lists the same skills and connections when the organization is looked up first", async () => {
    const skill = (id: string, data: Record<string, unknown>) =>
      prisma.agentSkill.create({
        data: { id: `${id}-${suffix}`, name: id, description: id, content: id, ...data },
      });
    const connection = (id: string, data: Record<string, unknown>) =>
      prisma.connection.create({
        data: {
          id: `${id}-${suffix}`,
          connectorId: "tracker",
          provider: "tracker",
          displayName: id,
          status: "connected",
          ...data,
        },
      });
    await runAsSystem("organization list fixture", async () => {
      await skill("own", { userId: member, spaceId: memberOwn });
      await skill("everywhere", { userId: member, spaceId: memberOwn, allSpaces: true });
      await skill("guest-own", { userId: guest, spaceId: team });
      await skill("shared", { organizationId });
      await skill("Another shared", { organizationId });
      await skill("elsewhere", { organizationId: otherOrganizationId });
      await connection("own", { userId: member, spaceId: memberOwn });
      await connection("guest-own", { userId: guest, spaceId: team });
      await connection("shared", { organizationId });
      await connection("elsewhere", { organizationId: otherOrganizationId });
    });
    const orderBy = [
      { organizationId: { sort: "asc", nulls: "first" } },
      { name: "asc" },
      { id: "asc" },
    ] as const;
    const scopes = [
      [team, admin],
      [team, member],
      [memberOwn, member],
      [team, guest],
      [outsiderSpace, outsider],
      [outsiderSpace, member],
    ] as const;
    const listed = await Promise.all(
      scopes.map(([spaceId, userId]) =>
        runAsTenant({ spaceId, userId }, async () => {
          const scope = { spaceId, userId };
          const skills = async (where: object) =>
            (
              await prisma.agentSkill.findMany({
                where,
                orderBy: [...orderBy],
                select: { id: true },
              })
            )
              .map(({ id }) => id)
              .filter((id) => id.endsWith(suffix));
          const connections = async (where: object) =>
            (
              await prisma.connection.findMany({
                where,
                orderBy: { id: "asc" },
                select: { id: true },
              })
            )
              .map(({ id }) => id)
              .filter((id) => id.endsWith(suffix));
          return {
            before: {
              skills: await skills(personalOrOrganizationItemIn(scope)),
              connections: await connections(connectionIn(scope)),
            },
            after: {
              skills: await skills(await personalOrOrganizationItemListIn(prisma, scope)),
              connections: await connections(await connectionListIn(prisma, scope)),
            },
          };
        }),
      ),
    );
    for (const { before, after } of listed) expect(after).toEqual(before);
    expect(listed[2]?.after).toEqual({
      skills: [
        `everywhere-${suffix}`,
        `own-${suffix}`,
        `Another shared-${suffix}`,
        `shared-${suffix}`,
      ],
      connections: [`own-${suffix}`, `shared-${suffix}`],
    });
  });

  it("is managed by the organization's admins alone", async () => {
    expect(await managedOrganizationId(prisma, { spaceId: memberOwn, userId: admin })).toBe(
      organizationId,
    );
    expect(await managedOrganizationId(prisma, { spaceId: memberOwn, userId: member })).toBeNull();
    expect(await managedOrganizationId(prisma, { spaceId: team, userId: guest })).toBeNull();
  });

  it("is found at its address in another spelling", async () => {
    const scope = { spaceId: memberOwn, userId: member };
    expect(
      await runAsTenant(scope, () =>
        organizationServerAt(prisma, scope, "HTTPS://tracker.example.test:443/mcp"),
      ),
    ).toEqual({ id: serverId, name: "Tracker" });
  });

  const claim = (spaceIds: string[]) => {
    const scope = { spaceId: spaceIds[0]!, userId: member };
    return runAsTenant(scope, () =>
      prisma.$transaction((tx) =>
        assertNameFreeWhereAvailable(tx, "mcpServer", scope, "tracker", {
          allSpaces: false,
          spaceIds,
        }),
      ),
    );
  };

  it("takes its name in its organization's Spaces", async () => {
    await expect(claim([memberOwn])).rejects.toMatchObject({ name: "NameTakenError" });
  });

  it("leaves its name free in another organization the member belongs to", async () => {
    await expect(claim([outsiderSpace])).resolves.toBeUndefined();
  });

  it("reaches only the Spaces its admins chose, and none once they are gone", async () => {
    const limit = (spaceIds: string[]) =>
      runAsSystem("limit an organization's MCP server", async () => {
        await prisma.organizationMcpServerSpace.deleteMany({ where: { serverId } });
        await prisma.organizationMcpServerSpace.createMany({
          data: spaceIds.map((spaceId) => ({ serverId, spaceId, organizationId })),
        });
        await prisma.mcpServer.update({
          where: { id: serverId },
          data: { inChosenSpaces: true },
        });
      });
    const servers = async (spaceId: string, userId: string) => {
      const { rows, servers } = await reachable(spaceId, userId);
      return { rows, servers };
    };
    try {
      await limit([memberOwn]);
      expect(await servers(memberOwn, member)).toEqual({ rows: 1, servers: 1 });
      expect(await servers(team, admin)).toEqual({ rows: 0, servers: 0 });
      // Deleting the last chosen Space removes its row; the server stays limited, so in none.
      await limit([]);
      expect(await servers(memberOwn, member)).toEqual({ rows: 0, servers: 0 });
      expect(await servers(team, admin)).toEqual({ rows: 0, servers: 0 });
    } finally {
      await runAsSystem("limit an organization's MCP server", async () => {
        await prisma.organizationMcpServerSpace.deleteMany({ where: { serverId } });
        await prisma.mcpServer.update({
          where: { id: serverId },
          data: { inChosenSpaces: false },
        });
      });
    }
    expect(await servers(team, admin)).toEqual({ rows: 1, servers: 1 });
  });
});
