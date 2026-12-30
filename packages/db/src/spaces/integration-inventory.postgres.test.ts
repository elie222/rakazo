import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem, runAsTenant } from "../database/row-security.js";
import { getOrganizationIntegrations } from "./integration-inventory.js";
import { setSpacePaused } from "./space-pause.js";

const url = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

it.skipIf(!url)(
  "limits inventory reads and change signals to current managers across Spaces",
  async () => {
    const db = createDb(url!);
    const system = asSystem(db.prisma);
    const listener = await db.pool.connect();
    const organizationId = randomUUID();
    const other = randomUUID();
    const userId = randomUUID();
    const owner = randomUUID();
    const admin = randomUUID();
    const outsider = randomUUID();
    const spaceId = randomUUID();
    const createdAt = new Date();
    const users = [owner, admin, userId, outsider];
    const topics = users.map((id) => `space-changes:inventory:${id}`);
    const received: { topic: string; payload: string }[] = [];
    listener.on("notification", ({ payload }) => {
      if (!payload) return;
      const signal: { topic: string; payload: string } = JSON.parse(payload);
      if (
        topics.includes(signal.topic) ||
        users.some(
          (id) =>
            signal.topic === `organization-changes:${id}` ||
            signal.topic === `incoming-calls:${id}`,
        )
      )
        received.push(signal);
    });
    async function expectSignals(expected = topics.slice(0, 2)) {
      // A round trip on the listener drains notifications from the preceding commits.
      await listener.query("SELECT 1");
      expect(received.splice(0).sort((a, b) => a.topic.localeCompare(b.topic))).toEqual(
        [...expected].sort().map((topic) => ({
          topic,
          payload: topics.includes(topic) ? "integrationInventory" : "",
        })),
      );
    }
    try {
      await system.user.createMany({
        data: users.map((id) => ({
          id,
          name: "User",
          email: `${id}@example.test`,
          emailVerified: true,
        })),
      });
      await system.organization.createMany({
        data: [organizationId, other].map((id) => ({ id, name: "Team", slug: id, createdAt })),
      });
      await system.member.createMany({
        data: [
          { userId: owner, role: "owner", organizationId },
          { userId: admin, role: "member, admin", organizationId },
          { userId, role: "member", organizationId },
          { userId: outsider, role: "owner", organizationId: other },
          { userId, role: "member", organizationId: other },
        ].map((row) => ({ ...row, id: randomUUID(), createdAt })),
      });
      await system.space.createMany({
        data: [
          {
            id: organizationId,
            organizationId,
            name: "Default",
            isDefault: true,
            createdByUserId: owner,
          },
          { id: spaceId, organizationId, createdByUserId: owner, name: "First" },
          { id: other, organizationId: other, createdByUserId: outsider, name: "Other" },
        ],
      });
      await system.spaceMember.createMany({
        data: [
          { id: randomUUID(), spaceId, organizationId, userId, createdAt },
          { id: randomUUID(), spaceId, organizationId, userId: admin, createdAt },
          { id: randomUUID(), spaceId: other, organizationId: other, userId, createdAt },
        ],
      });
      await listener.query("LISTEN rakazo_events");
      const app = await system.connection.create({
        data: {
          spaceId,
          userId,
          status: "connected",
          provider: "G-Cal",
          connectorId: "connector",
          displayName: "Personal",
        },
      });
      await expectSignals();
      const readInventory = () => getOrganizationIntegrations(system, { spaceId, userId: admin });
      expect(await readInventory()).toMatchObject([
        { kind: "app", name: "Google Calendar", connectedMembers: 1 },
      ]);
      const member = { organizationId_userId: { organizationId, userId } };
      await system.member.update({ where: member, data: { role: "guest" } });
      await expectSignals();
      await system.member.update({ where: member, data: { role: "member" } });
      await expectSignals();
      await system.connection.update({ where: { id: app.id }, data: { status: "revoked" } });
      await expectSignals();
      const server = await runAsTenant({ spaceId, userId }, () =>
        db.prisma.mcpServer.create({
          data: { spaceId, userId, slug: "test", name: "Test", transport: "streamable_http" },
        }),
      );
      expect(server.inventoryOrganizationId).toBe(organizationId);
      const where = { id: server.id };
      await expectSignals();
      await system.mcpServer.update({ where, data: { name: "Renamed", enabled: true } });
      await expectSignals([]);
      await system.mcpServer.update({ where, data: { enabled: false } });
      await expectSignals();
      await system.mcpServer.update({ where, data: { enabled: true } });
      await expectSignals();
      await system.mcpServer.update({ where, data: { spaceId: other } });
      await expectSignals();
      const account = await runAsTenant({ spaceId: other, userId }, () =>
        db.prisma.mcpServer.create({
          data: {
            spaceId: other,
            userId,
            accountOfId: server.id,
            slug: "secondary",
            name: "Secondary",
            transport: "streamable_http",
          },
        }),
      );
      expect(account.inventoryOrganizationId).toBe(organizationId);
      await system.mcpServer.delete({ where: { id: account.id } });
      await system.mcpServer.delete({ where });
      await expectSignals([]);
      const installed = await runAsTenant({ spaceId, userId }, () =>
        db.prisma.capabilityInstall.create({
          data: {
            spaceId,
            userId,
            kind: "mcp",
            name: "Private source",
            source: "https://example.test",
            allSpaces: true,
          },
        }),
      );
      await expectSignals();
      expect(installed.inventoryOrganizationId).toBe(organizationId);
      const installedWhere = { id: installed.id };
      await system.capabilityInstall.update({ where: installedWhere, data: { spaceId: other } });
      await expectSignals();
      await system.capabilityInstall.delete({ where: installedWhere });
      await expectSignals([]);
      // An account-wide plugin can live in another team. Only the enabling team hears it.
      const plugin = await system.capabilityInstall.create({
        data: {
          spaceId: other,
          userId,
          kind: "plugin",
          name: "Plugin",
          source: "local",
          allSpaces: true,
        },
      });
      const connector = await runAsTenant({ spaceId, userId }, () =>
        db.prisma.mcpServer.create({
          data: {
            spaceId: other,
            userId,
            installId: plugin.id,
            allSpaces: true,
            inventoryOrganizationId: organizationId,
            slug: "plugin",
            name: "Connector",
            transport: "streamable_http",
          },
        }),
      );
      await expectSignals();
      expect(await readInventory()).toMatchObject([{ kind: "mcp", connectedMembers: 1 }]);
      for (const installId of [null, plugin.id]) {
        await system.mcpServer.update({ where: { id: connector.id }, data: { installId } });
        await expectSignals();
        expect(await readInventory()).toHaveLength(installId ? 1 : 0);
      }
      for (const deletingAt of [new Date(), null]) {
        await system.space.update({ where: { id: other }, data: { deletingAt } });
        await expectSignals([
          ...topics.slice(0, 2),
          topics[3]!,
          `organization-changes:${userId}`,
          `incoming-calls:${userId}`,
        ]);
        expect(await readInventory()).toHaveLength(deletingAt ? 0 : 1);
      }
      await system.mcpServer.delete({ where: { id: connector.id } });
      await expectSignals();
      const shared = await system.mcpServer.create({
        data: { organizationId, slug: "shared", name: "Shared", transport: "streamable_http" },
      });
      await expectSignals();
      await system.mcpServer.delete({ where: { id: shared.id } });
      await expectSignals();
      await system.spaceMember.deleteMany({ where: { spaceId, userId } });
      await expectSignals([...topics.slice(0, 2), `organization-changes:${userId}`]);
      await system.spaceMember.create({
        data: { id: randomUUID(), spaceId, organizationId, userId, createdAt },
      });
      await expectSignals([...topics.slice(0, 2), `organization-changes:${userId}`]);
      await system.spaceMember.deleteMany({ where: { spaceId, userId } });
      await expectSignals([...topics.slice(0, 2), `organization-changes:${userId}`]);
      const actor = { spaceId, userId: admin };
      const landing = [`organization-changes:${admin}`, `incoming-calls:${admin}`];
      await setSpacePaused(system, spaceId, true);
      await expectSignals(landing);
      await expect(getOrganizationIntegrations(system, actor)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await setSpacePaused(system, spaceId, true);
      await expectSignals([]);
      await setSpacePaused(system, spaceId, false);
      await expectSignals(landing);
      await system.space.update({ where: { id: spaceId }, data: { deletingAt: new Date() } });
      await expectSignals([...landing, ...topics.slice(0, 2)]);
      await system.space.update({ where: { id: spaceId }, data: { deletingAt: null } });
      await expectSignals([...landing, ...topics.slice(0, 2)]);

      // An organization admin may have been removed from the request Space.
      await expect(
        getOrganizationIntegrations(system, { spaceId: organizationId, userId: admin }),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      // Commit the demotion and a new connection between the role check and the counts.
      const racing = db.prisma.$extends({
        query: {
          member: {
            async findFirst({ args, query }) {
              const result = await query(args);
              await system.member.update({
                where: { organizationId_userId: { organizationId, userId: admin } },
                data: { role: "member" },
              });
              await system.mcpServer.create({
                data: {
                  organizationId,
                  slug: "later",
                  name: "Later",
                  transport: "streamable_http",
                },
              });
              return result;
            },
          },
        },
      });
      await runAsSystem("read the inventory across a demotion", async () => {
        expect(await getOrganizationIntegrations(racing as typeof db.prisma, actor)).toEqual([]);
        await expect(getOrganizationIntegrations(db.prisma, actor)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      });
    } finally {
      listener.release(true);
      await system.organization.deleteMany({ where: { id: { in: [organizationId, other] } } });
      await system.user.deleteMany({ where: { id: { in: users } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  },
);
