import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { MCP_TOOL_AUTH_FAILURE, writeMcpServerHealth } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
type Probe = NonNullable<RouterDeps["mcp"]>["probe"];

describe.skipIf(!enabled)("MCP server health (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  const suffix = randomUUID();
  const organizationId = `mcp-health-org-${suffix}`;
  const spaceId = `mcp-health-space-${suffix}`;
  const people = {
    owner: `mcp-health-owner-${suffix}`,
    admin: `mcp-health-admin-${suffix}`,
    member: `mcp-health-member-${suffix}`,
  } as const;
  /** The organization's server, and one the member added. */
  let sharedId: string;
  let ownId: string;

  const actorOf = (userId: string): Actor => ({
    spaceId,
    userId,
    email: `${userId}@example.test`,
    isDeploymentOwner: false,
  });
  /**
   * Checks a server as `userId`. The probe reports a healthy server and records nothing itself,
   * so what the row holds afterwards is what the procedure wrote.
   */
  const servers = (userId: string, probe?: Probe) =>
    createRouterClient(
      createRouter({
        prisma,
        events: { notify: vi.fn() },
        mcpOAuth: {
          summaryFor: vi.fn(async () => ({ status: "none", clientId: null, credential: true })),
          inspectOAuthRequirements: async () => ({
            oauthClientRequired: false,
            authorizationServer: null,
          }),
        },
        mcp: { probe },
        env: {
          webOrigin: "http://localhost:5173",
          defaultProvider: "fake",
          defaultModel: "fake",
        },
        dataDir: "/tmp/mcp-health-db-test",
      } as unknown as RouterDeps),
      { context: { actor: actorOf(userId) } },
    ).mcp.servers;
  const check = (userId: string, id: string, probe: Probe) =>
    runAsTenant(actorOf(userId), () => servers(userId, probe).test({ id }));
  const sharedRow = () =>
    runAsSystem("read the organization server's health", () =>
      prisma.mcpServer.findUniqueOrThrow({ where: { id: sharedId } }),
    );

  beforeAll(() =>
    runAsSystem("MCP server health fixture", async () => {
      db = createDb(process.env.DATABASE_URL!);
      prisma = db.prisma;
      await prisma.organization.create({
        data: { id: organizationId, name: "Team", slug: organizationId, createdAt: new Date() },
      });
      for (const [role, userId] of Object.entries(people)) {
        await prisma.user.create({
          data: { id: userId, name: role, email: `${userId}@example.test` },
        });
        await prisma.member.create({
          data: { id: userId, organizationId, userId, role, createdAt: new Date() },
        });
      }
      await prisma.space.create({
        data: {
          id: spaceId,
          organizationId,
          name: "General",
          isDefault: true,
          createdByUserId: people.owner,
        },
      });
      const remote = {
        transport: "streamable_http",
        endpoint: "https://mcp.tracker.example.test/mcp",
        healthStatus: "ok",
        healthToolCount: 4,
        healthCheckedAt: new Date("2026-10-21T10:00:00.000Z"),
      };
      sharedId = (
        await prisma.mcpServer.create({
          data: { ...remote, organizationId, slug: "tracker", name: "Tracker" },
        })
      ).id;
      ownId = (
        await prisma.mcpServer.create({
          data: { ...remote, spaceId, userId: people.member, slug: "own", name: "Own" },
        })
      ).id;
    }),
  );
  afterAll(() =>
    runAsSystem("MCP server health fixture", async () => {
      if (!prisma) return;
      await prisma.organization.deleteMany({ where: { id: organizationId } });
      await prisma.user.deleteMany({ where: { id: { in: Object.values(people) } } });
      await prisma.$disconnect();
      await db.pool.end();
    }),
  );

  it("restricts organization tools to managers and refuses stale edits and personal servers", async () => {
    const { revision } = await sharedRow();
    const set = (
      userId: string,
      tools: string[] | null,
      expectedRevision = revision,
      id = sharedId,
    ) =>
      runAsTenant(actorOf(userId), () =>
        servers(userId).organizationTools({ id, tools, expectedRevision }),
      );
    await expect(set(people.member, [])).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(set(people.admin, [], revision, ownId)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await set(people.admin, ["search"]);
    await expect(set(people.owner, null)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await sharedRow()).toMatchObject({ organizationTools: ["search"], healthStatus: "ok" });
    await runAsSystem("start an MCP install before editing access", () =>
      writeMcpServerHealth(prisma, { id: sharedId }, { status: "installing" }),
    );
    await set(people.owner, [], revision + 1);
    expect(await sharedRow()).toMatchObject({ organizationTools: [], healthStatus: "unknown" });
    await set(people.admin, null, revision + 2);
    expect((await sharedRow()).organizationTools).toBeNull();
  });

  it("lets only an owner or an admin check the organization's server", async () => {
    const probe = vi.fn<Probe>(async () => ({
      status: "ok",
      toolCount: 2,
    }));
    const before = await sharedRow();

    await expect(
      runAsTenant(actorOf(people.member), () =>
        servers(people.member, probe).tools({ id: sharedId }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(check(people.member, sharedId, probe)).rejects.toMatchObject({
      name: "IsolationError",
    });
    expect(probe).not.toHaveBeenCalled();
    expect(await sharedRow()).toEqual(before);

    for (const manager of [people.owner, people.admin]) {
      const checked = await check(manager, sharedId, probe);
      expect(checked).toMatchObject({
        id: sharedId,
        manageable: true,
        health: { status: "ok", toolCount: 2 },
      });
    }
    expect(probe).toHaveBeenCalledTimes(2);
    expect(await sharedRow()).toMatchObject({ healthStatus: "ok", healthToolCount: 2 });
  });

  it("refuses to persist health when an admin is demoted during the probe", async () => {
    const before = await sharedRow();
    const probe = vi.fn<Probe>(async () => {
      await runAsSystem("demote admin during probe", () =>
        prisma.member.update({ where: { id: people.admin }, data: { role: "member" } }),
      );
      return { status: "error", message: "timed out", toolCount: null };
    });

    try {
      await expect(check(people.admin, sharedId, probe)).rejects.toMatchObject({
        name: "IsolationError",
      });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(probe).toHaveBeenCalledWith(
        expect.objectContaining({ id: sharedId }),
        expect.objectContaining({ recordHealth: false }),
      );
      expect(await sharedRow()).toEqual(before);
    } finally {
      await runAsSystem("restore admin role", () =>
        prisma.member.update({ where: { id: people.admin }, data: { role: "admin" } }),
      );
    }
  });

  it("keeps a credential rejection that arrives while a connection test lists tools", async () => {
    const checked = await check(people.member, ownId, async () => {
      await runAsSystem("record a rejected tool call during discovery", () =>
        writeMcpServerHealth(
          prisma,
          { id: ownId },
          { status: "error", message: MCP_TOOL_AUTH_FAILURE },
        ),
      );
      return { status: "ok", toolCount: 2 };
    });
    expect(checked.health).toMatchObject({ status: "error", message: MCP_TOOL_AUTH_FAILURE });
    await runAsSystem("record a successful tool call", async () => {
      expect(
        await writeMcpServerHealth(prisma, { id: ownId }, { status: "ok", toolSucceeded: true }),
      ).toBe(true);
    });
  });

  it("keeps newer health when an earlier observation is written later", async () => {
    const before = await sharedRow();
    const earlier = new Date(before.healthCheckedAt!.getTime() - 1);
    await runAsSystem("write an older MCP health observation", () =>
      writeMcpServerHealth(
        prisma,
        { id: sharedId, revision: before.revision },
        { status: "error", message: "timed out" },
        earlier,
      ),
    );
    expect(await sharedRow()).toEqual(before);
  });

  it("keeps a server the member added checkable by them alone", async () => {
    const probe = vi.fn<Probe>(async () => ({
      status: "ok",
      toolCount: 2,
    }));

    expect(await check(people.member, ownId, probe)).toMatchObject({ id: ownId });
    await expect(check(people.owner, ownId, probe)).rejects.toMatchObject({
      name: "IsolationError",
    });
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
