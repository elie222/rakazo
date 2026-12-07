import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import {
  EncryptedSecretStore,
  lockMcpOAuthMaterial,
  McpOAuthBroker,
  withSecretPersistence,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { connectionToolRuleValue } from "@rakazo/contracts";
import { pollUntil } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { createDb, lockOwner, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { rehomeItemsLeaving } from "../spaces/name-claims.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("MCP server accounts (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let actor: Actor;
  let botIds: string[];
  const suffix = randomUUID();
  const organizationId = `mcp-accounts-org-${suffix}`;
  const email = `mcp-accounts-user-${suffix}@example.test`;
  const secrets = new EncryptedSecretStore("fake-mcp-accounts-test-encryption-key");
  const client = () =>
    createRouterClient(
      createRouter({
        prisma,
        secrets,
        mcpOAuth: new McpOAuthBroker(prisma, secrets),
        remoteConnectors: {
          resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        },
        events: { notify: vi.fn() },
        jobs: { enqueue: vi.fn(async () => undefined) },
        env: {
          webOrigin: "http://localhost:5173",
          defaultProvider: "fake",
          defaultModel: "fake",
          adminEmails: [email],
          mcpStdioEnabled: true,
          mcpStdioAllowedCommands: ["fake-drive-mcp", "fake-sheets-mcp"],
        },
        dataDir: "/tmp/mcp-accounts-db-test",
      } as unknown as RouterDeps),
      { context: { actor } },
    );

  beforeAll(() =>
    runAsSystem("mcp accounts fixture", async () => {
      db = createDb(process.env.DATABASE_URL!);
      prisma = withSecretPersistence(db.prisma, secrets);
      const userId = `mcp-accounts-user-${suffix}`;
      const spaceId = `mcp-accounts-space-${suffix}`;
      await prisma.user.create({
        data: {
          id: userId,
          name: "Accounts",
          email: `${userId}@example.test`,
          // A local server is added by an admin.
          emailVerified: true,
        },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Accounts", slug: organizationId, createdAt: new Date() },
      });
      await prisma.space.create({
        data: {
          id: spaceId,
          organizationId,
          name: "General",
          isDefault: true,
          createdByUserId: userId,
        },
      });
      botIds = await Promise.all(
        ["Mail", "Research"].map(
          async (name) =>
            (await prisma.bot.create({ data: { spaceId, userId, name, color: "blue" } })).id,
        ),
      );
      actor = { spaceId, userId, email, isDeploymentOwner: false };
    }),
  );
  afterAll(() =>
    runAsSystem("mcp accounts fixture", async () => {
      if (prisma) {
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: actor?.userId } });
        await prisma.$disconnect();
        await db.pool.end();
      }
      await secrets.close();
    }),
  );

  it("adds an account with the server's address and bots but its own client and tool names", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const gmail = await rpc.mcp.servers.createForBots({
        config: {
          slug: "gmail",
          name: "Gmail",
          transport: "streamable_http",
          endpoint: "https://gmail.example.test/mcp",
          headers: {},
          oauthClient: { clientId: "personal-client" },
        },
        botIds: [botIds[0]!],
      });
      // A bot kept to some of the server's tools stays kept to them on the new account.
      await prisma.botMcpServer.updateMany({
        where: { serverId: gmail.id },
        data: { allowAllTools: false, allowedTools: ["search"] },
      });
      // So does a confirmation asked for on one of its tools.
      await prisma.actionApprovalRule.create({
        data: {
          spaceId: actor.spaceId,
          createdByUserId: actor.userId,
          effect: "require_approval",
          matchKind: "tool",
          matchValue: "mcp__gmail__send_email",
        },
      });

      const work = await rpc.mcp.servers.addAccount({
        id: gmail.id,
        name: "Work",
        oauthClient: { clientId: "work-client", clientSecret: "work-client-secret" },
      });

      expect(work).toMatchObject({
        accountOfId: gmail.id,
        name: "Gmail (Work)",
        slug: "gmail-work",
        endpoint: gmail.endpoint,
        oauthClientId: "work-client",
        allBots: false,
      });
      const assigned = await prisma.botMcpServer.findMany({ where: { serverId: work.id } });
      expect(assigned).toMatchObject([
        { botId: botIds[0], allowAllTools: false, allowedTools: ["search"] },
      ]);
      const rules = await prisma.actionApprovalRule.findMany({
        where: { createdByUserId: actor.userId, matchValue: "mcp__gmail-work__send_email" },
      });
      expect(rules).toMatchObject([{ effect: "require_approval", spaceId: actor.spaceId }]);
      // An account of an account would read as "Gmail (Work) (Home)"; it belongs to the server.
      await expect(rpc.mcp.servers.addAccount({ id: work.id, name: "Home" })).rejects.toThrow(
        "This MCP server cannot have other accounts.",
      );
      // A plugin's server is removed and placed with its plugin, which would leave accounts behind.
      const plugin = await prisma.capabilityInstall.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          kind: "plugin",
          name: "Mail",
          source: "test",
        },
      });
      await prisma.mcpServer.update({ where: { id: gmail.id }, data: { installId: plugin.id } });
      await expect(rpc.mcp.servers.addAccount({ id: gmail.id, name: "Home" })).rejects.toThrow(
        "This MCP server cannot have other accounts.",
      );
      await prisma.mcpServer.update({ where: { id: gmail.id }, data: { installId: null } });
      await prisma.capabilityInstall.delete({ where: { id: plugin.id } });
      // Removing the server leaves its accounts as servers of their own.
      await rpc.mcp.servers.remove({ id: gmail.id });
      const [left] = await rpc.mcp.servers.list();
      expect(left).toMatchObject({ id: work.id, accountOfId: null });
    }));

  it("keeps an account where its server is, with its own header and a client saved with it", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const crm = await rpc.mcp.servers.create({
        slug: "crm",
        name: "CRM",
        transport: "streamable_http",
        endpoint: "https://crm.example.test/mcp",
        headers: { "X-Api-Key": "parent-key" },
      });
      // Limited to the Space it was added in.
      const parent = await prisma.mcpServer.update({
        where: { id: crm.id },
        data: { allSpaces: false },
      });
      await prisma.secret.update({
        where: { id: parent.secretId! },
        data: { spaceId: actor.spaceId },
      });

      const sales = await rpc.mcp.servers.addAccount({
        id: crm.id,
        name: "Sales",
        headers: { "X-Api-Key": "sales-key" },
        newOAuthClient: { name: "Sales client", clientId: "sales-client" },
      });
      expect(sales).toMatchObject({ accountOfId: crm.id, headerKeys: ["X-Api-Key"] });
      const row = await prisma.mcpServer.findUniqueOrThrow({
        where: { id: sales.id },
        include: { availableIn: true, oauthClientRef: true, secret: true },
      });
      expect(row).toMatchObject({
        allSpaces: false,
        availableIn: [],
        oauthClientRef: { name: "Sales client", clientId: "sales-client" },
        secret: { spaceId: actor.spaceId },
      });
    }));

  it("moves an account with its server when the server's Spaces change", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const otherSpaceId = `mcp-accounts-elsewhere-${suffix}`;
      await runAsSystem("mcp accounts fixture", async () => {
        await prisma.space.create({
          data: { id: otherSpaceId, organizationId, name: "Other", createdByUserId: actor.userId },
        });
        await prisma.member.createMany({
          data: {
            id: `${actor.userId}-m`,
            organizationId,
            userId: actor.userId,
            role: "owner",
            createdAt: new Date(),
          },
          skipDuplicates: true,
        });
        await prisma.spaceMember.createMany({
          data: [actor.spaceId, otherSpaceId].map((spaceId) => ({
            id: `${actor.userId}-${spaceId}`,
            organizationId,
            spaceId,
            userId: actor.userId,
            createdAt: new Date(),
          })),
          skipDuplicates: true,
        });
      });
      const journal = await rpc.mcp.servers.create({
        slug: "journal",
        name: "Journal",
        transport: "streamable_http",
        endpoint: "https://journal.example.test/mcp",
        headers: {},
      });
      const team = await rpc.mcp.servers.addAccount({
        id: journal.id,
        name: "Team",
        headers: { "X-Api-Key": "team-key" },
      });
      const account = () =>
        runAsSystem("mcp accounts fixture", () =>
          prisma.mcpServer.findUniqueOrThrow({
            where: { id: team.id },
            include: { availableIn: { select: { spaceId: true } }, secret: true },
          }),
        );

      await rpc.availability.set({
        kind: "mcpServer",
        id: journal.id,
        allSpaces: false,
        spaceIds: [actor.spaceId],
      });
      expect(await account()).toMatchObject({
        allSpaces: false,
        availableIn: [],
        secret: { spaceId: actor.spaceId },
      });
      await rpc.availability.set({
        kind: "mcpServer",
        id: journal.id,
        allSpaces: false,
        spaceIds: [actor.spaceId, otherSpaceId],
      });
      expect(await account()).toMatchObject({
        spaceId: actor.spaceId,
        allSpaces: false,
        availableIn: [{ spaceId: otherSpaceId }],
        secret: { spaceId: null },
      });
      // One added now says where it is, not just its home Space.
      const personal = await rpc.mcp.servers.addAccount({ id: journal.id, name: "Personal" });
      expect(personal.availability).toEqual({
        allSpaces: false,
        spaceIds: [actor.spaceId, otherSpaceId],
      });
      await rpc.availability.set({
        kind: "mcpServer",
        id: journal.id,
        allSpaces: true,
        spaceIds: [actor.spaceId],
      });
      expect(await account()).toMatchObject({ allSpaces: true, availableIn: [] });

      // Only the server is placed: the account is neither listed nor placed on its own.
      await expect(
        rpc.availability.set({
          kind: "mcpServer",
          id: team.id,
          allSpaces: false,
          spaceIds: [otherSpaceId],
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const items = (await rpc.availability.items()).map((item) => item.id);
      expect(items).toContain(journal.id);
      expect(items).not.toContain(team.id);
      const newSpaceId = `mcp-accounts-new-${suffix}`;
      await runAsSystem("mcp accounts fixture", async () => {
        await prisma.space.create({
          data: { id: newSpaceId, organizationId, name: "New", createdByUserId: actor.userId },
        });
        await prisma.spaceMember.create({
          data: {
            id: `${actor.userId}-${newSpaceId}`,
            organizationId,
            spaceId: newSpaceId,
            userId: actor.userId,
            createdAt: new Date(),
          },
        });
      });
      await rpc.availability.chooseForSpace({
        spaceId: newSpaceId,
        items: [{ kind: "mcpServer", id: team.id }],
      });
      const moved = await account();
      expect(moved.allSpaces).toBe(false);
      expect(moved.availableIn.map((entry) => entry.spaceId)).not.toContain(newSpaceId);
    }));

  it("keeps a server and its accounts together when their Space is deleted", async () => {
    const [doomed, kept] = [`mcp-accounts-doomed-${suffix}`, `mcp-accounts-kept-${suffix}`];
    await runAsSystem("mcp accounts fixture", async () => {
      for (const [id, name] of [
        [doomed, "Doomed"],
        [kept, "Kept"],
      ] as const) {
        await prisma.space.create({
          data: { id, organizationId, name, createdByUserId: actor.userId },
        });
        await prisma.spaceMember.create({
          data: {
            id: `${actor.userId}-${id}`,
            organizationId,
            spaceId: id,
            userId: actor.userId,
            createdAt: new Date(),
          },
        });
      }
    });
    const there = { ...actor, spaceId: doomed };
    const addWithAccount = (slug: string) =>
      runAsTenant(there, async () => {
        const rpc = createRouterClient(
          createRouter({
            prisma,
            secrets,
            mcpOAuth: new McpOAuthBroker(prisma, secrets),
            remoteConnectors: {
              resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
            },
            events: { notify: vi.fn() },
            jobs: { enqueue: vi.fn(async () => undefined) },
            env: { webOrigin: "http://localhost:5173", defaultProvider: "fake" },
            dataDir: "/tmp/mcp-accounts-db-test",
          } as unknown as RouterDeps),
          { context: { actor: there } },
        );
        const server = await rpc.mcp.servers.create({
          slug,
          name: slug,
          transport: "streamable_http",
          endpoint: `https://${slug}.example.test/mcp`,
          headers: {},
        });
        const account = await rpc.mcp.servers.addAccount({ id: server.id, name: "Work" });
        return [server.id, account.id];
      });
    const moving = await addWithAccount("rehomed");
    const blocked = await addWithAccount("stranded");
    const homes = (ids: string[]) =>
      runAsSystem("mcp accounts fixture", async () =>
        (await prisma.mcpServer.findMany({ where: { id: { in: ids } } })).map((row) => row.spaceId),
      );
    // Servers in every Space move to the member's first other one.
    const home = await runAsSystem("mcp accounts fixture", async () => {
      const first = await prisma.spaceMember.findFirstOrThrow({
        where: { userId: actor.userId, spaceId: { not: doomed } },
        orderBy: { createdAt: "asc" },
      });
      // The second server's account cannot move: its name is taken where it would go.
      const taken = await prisma.mcpServer.findUniqueOrThrow({ where: { id: blocked[1]! } });
      await prisma.mcpServer.create({
        data: {
          spaceId: first.spaceId,
          userId: actor.userId,
          slug: taken.slug,
          name: "Taken",
          transport: "streamable_http",
          endpoint: "https://taken.example.test/mcp",
        },
      });
      return first.spaceId;
    });

    await runAsSystem("mcp accounts fixture", () => rehomeItemsLeaving(prisma, doomed));
    expect(await homes(moving)).toEqual([home, home]);
    expect(await homes(blocked)).toEqual([doomed, doomed]);
  });

  it("moves an account added while its server's Spaces change", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const laterSpaceId = `mcp-accounts-later-${suffix}`;
      await runAsSystem("mcp accounts fixture", async () => {
        await prisma.space.create({
          data: { id: laterSpaceId, organizationId, name: "Later", createdByUserId: actor.userId },
        });
        await prisma.member.createMany({
          data: {
            id: `${actor.userId}-m`,
            organizationId,
            userId: actor.userId,
            role: "owner",
            createdAt: new Date(),
          },
          skipDuplicates: true,
        });
        await prisma.spaceMember.createMany({
          data: [actor.spaceId, laterSpaceId].map((spaceId) => ({
            id: `${actor.userId}-${spaceId}`,
            organizationId,
            spaceId,
            userId: actor.userId,
            createdAt: new Date(),
          })),
          skipDuplicates: true,
        });
      });
      const wiki = await rpc.mcp.servers.create({
        slug: "wiki",
        name: "Wiki",
        transport: "streamable_http",
        endpoint: "https://wiki.example.test/mcp",
        headers: {},
      });

      // An account insert holding the owner's names lock, as adding an account does, until the
      // availability change below is waiting on it.
      const inserted = deferred<string>();
      const release = deferred();
      const adding = runAsSystem("mcp accounts fixture", () =>
        db.prisma.$transaction(
          async (tx) => {
            await lockOwner(tx, actor.userId, "names:mcpServer");
            const row = await tx.mcpServer.create({
              data: {
                spaceId: actor.spaceId,
                userId: actor.userId,
                slug: "wiki-team",
                name: "Wiki (Team)",
                transport: "streamable_http",
                endpoint: "https://wiki.example.test/mcp",
                accountOfId: wiki.id,
              },
            });
            inserted.resolve(row.id);
            await release.promise;
          },
          { timeout: 30_000 },
        ),
      );
      const accountId = await inserted.promise;
      const placing = rpc.availability.set({
        kind: "mcpServer",
        id: wiki.id,
        allSpaces: false,
        spaceIds: [actor.spaceId, laterSpaceId],
      });
      placing.catch(() => undefined);
      const lockKey = `names:mcpServer:${actor.userId}`;
      await pollUntil(
        async () => {
          const [row] = await runAsSystem(
            "mcp accounts fixture",
            () =>
              db.prisma.$queryRaw<Array<{ waiting: number }>>`
              SELECT count(*)::int AS waiting FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
                AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${lockKey}, 0)`,
          );
          return (row?.waiting ?? 0) > 0;
        },
        { intervalMs: 20, timeoutMs: 10_000, waitingFor: "the availability change to wait" },
      );
      release.resolve();
      await adding;
      await placing;

      const account = await runAsSystem("mcp accounts fixture", () =>
        prisma.mcpServer.findUniqueOrThrow({
          where: { id: accountId },
          include: { availableIn: { select: { spaceId: true } } },
        }),
      );
      expect(account.availableIn).toEqual([{ spaceId: laterSpaceId }]);
    }));

  it("takes each account's credential lock before moving it with its server", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const ledger = await rpc.mcp.servers.create({
        slug: "ledger",
        name: "Ledger",
        transport: "streamable_http",
        endpoint: "https://ledger.example.test/mcp",
        headers: {},
      });
      const team = await rpc.mcp.servers.addAccount({
        id: ledger.id,
        name: "Team",
        headers: { "X-Api-Key": "team-key" },
      });
      // A credential write on the account, as an address change makes, holds its lock.
      const held = deferred();
      const release = deferred();
      const writing = runAsSystem("mcp accounts fixture", () =>
        db.prisma.$transaction(
          async (tx) => {
            await lockMcpOAuthMaterial(tx, team.id);
            held.resolve();
            await release.promise;
          },
          { timeout: 30_000 },
        ),
      );
      await held.promise;
      const placing = rpc.availability.set({
        kind: "mcpServer",
        id: ledger.id,
        allSpaces: false,
        spaceIds: [actor.spaceId],
      });
      placing.catch(() => undefined);
      await pollUntil(
        async () => {
          const [row] = await runAsSystem(
            "mcp accounts fixture",
            () =>
              db.prisma.$queryRaw<Array<{ waiting: number }>>`
              SELECT count(*)::int AS waiting FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted AND objsubid = 2
                AND classid::bigint = (hashtext('mcp-oauth-material')::bigint & 4294967295)
                AND objid::bigint = (hashtext(${team.id})::bigint & 4294967295)`,
          );
          return (row?.waiting ?? 0) > 0;
        },
        { intervalMs: 20, timeoutMs: 10_000, waitingFor: "the availability change to wait" },
      );
      release.resolve();
      await writing;
      await placing;
      const account = await runAsSystem("mcp accounts fixture", () =>
        prisma.mcpServer.findUniqueOrThrow({ where: { id: team.id } }),
      );
      expect(account.allSpaces).toBe(false);
    }));

  it("keeps an account of a disabled server off, so no bot can use it", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const files = await rpc.mcp.servers.create({
        slug: "files",
        name: "Files",
        transport: "streamable_http",
        endpoint: "https://files.example.test/mcp",
        headers: {},
      });
      await prisma.mcpServer.update({ where: { id: files.id }, data: { enabled: false } });

      const team = await rpc.mcp.servers.addAccount({ id: files.id, name: "Team" });
      expect(team).toMatchObject({ accountOfId: files.id, enabled: false });
    }));

  it("adds an account of a local server with the server's or its own arguments and its own environment", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const drive = await rpc.mcp.servers.create({
        slug: "drive",
        name: "Drive",
        transport: "stdio",
        command: "fake-drive-mcp",
        args: ["--read-only"],
        env: { DRIVE_TOKEN: "home-token" },
      });
      // Limited to the Space it was added in, which the account keeps.
      const parent = await prisma.mcpServer.update({
        where: { id: drive.id },
        data: { allSpaces: false },
      });
      await prisma.secret.update({
        where: { id: parent.secretId! },
        data: { spaceId: actor.spaceId },
      });

      const work = await rpc.mcp.servers.addAccount({
        id: drive.id,
        name: "Work",
        env: { DRIVE_TOKEN: "{{oauth.access_token}}" },
        oauthClient: { clientId: "work-client", authorizationServer: "https://auth.example.test" },
      });

      expect(work).toMatchObject({
        accountOfId: drive.id,
        slug: "drive-work",
        transport: "stdio",
        command: "fake-drive-mcp",
        hasArgs: true,
        envKeys: ["DRIVE_TOKEN"],
        oauthClientId: "work-client",
      });
      const row = await prisma.mcpServer.findUniqueOrThrow({
        where: { id: work.id },
        include: { secret: true },
      });
      const material = JSON.parse(await secrets.load(row.secret!.ciphertext, row.secret!.id));
      expect(row).toMatchObject({ allSpaces: false, secret: { spaceId: actor.spaceId } });
      expect(material).toMatchObject({
        args: ["--read-only"],
        env: { DRIVE_TOKEN: "{{oauth.access_token}}" },
      });
      // Its own arguments replace the server's, which may carry the server's token.
      const personal = await rpc.mcp.servers.addAccount({
        id: drive.id,
        name: "Personal",
        args: ["--profile", "personal"],
      });
      const personalRow = await prisma.mcpServer.findUniqueOrThrow({
        where: { id: personal.id },
        include: { secret: true },
      });
      const personalMaterial = JSON.parse(
        await secrets.load(personalRow.secret!.ciphertext, personalRow.secret!.id),
      );
      expect(personalMaterial.args).toEqual(["--profile", "personal"]);
      // A local server's client cannot discover where to sign in.
      await expect(
        rpc.mcp.servers.addAccount({
          id: drive.id,
          name: "Home",
          oauthClient: { clientId: "home-client" },
        }),
      ).rejects.toThrow("Add the OAuth client's authorization server.");
      await expect(
        rpc.mcp.servers.addAccount({
          id: drive.id,
          name: "Home",
          newOAuthClient: { name: "Home client", clientId: "home-client" },
        }),
      ).rejects.toThrow("Saved OAuth client must have an authorization server");
    }));

  it("refuses a member an account in a Space that limits tools, as it would a new server", async () => {
    const notes = await runAsTenant(actor, () =>
      client().mcp.servers.create({
        slug: "notes",
        name: "Notes",
        transport: "streamable_http",
        endpoint: "https://notes.example.test/mcp",
        headers: {},
      }),
    );
    // The Space allows the server by its id; the account would be another one.
    await runAsSystem("limit the Space's tools", () =>
      prisma.spacePolicy.create({
        data: { spaceId: actor.spaceId, restrictTools: true, allowedTools: [`mcp:${notes.id}`] },
      }),
    );
    try {
      await expect(
        runAsTenant(actor, () => client().mcp.servers.addAccount({ id: notes.id, name: "Team" })),
      ).rejects.toThrow("This Space's owner hasn't allowed this tool");
      const accounts = await runAsSystem("count accounts", () =>
        prisma.mcpServer.count({ where: { accountOfId: notes.id } }),
      );
      expect(accounts).toBe(0);
    } finally {
      await runAsSystem("lift the Space's limit", () =>
        prisma.spacePolicy.delete({ where: { spaceId: actor.spaceId } }),
      );
    }
  });

  it("brings the member's bots and stricter rules from every Space, never a standing allow", async () => {
    const otherSpaceId = `mcp-accounts-other-space-${suffix}`;
    const calendar = await runAsTenant(actor, () =>
      client().mcp.servers.create({
        slug: "calendar",
        name: "Calendar",
        transport: "streamable_http",
        endpoint: "https://calendar.example.test/mcp",
        headers: {},
      }),
    );
    // The server reaches another Space, where the member has a bot on it and rules for it.
    await runAsSystem("mcp accounts fixture", async () => {
      await prisma.space.create({
        data: { id: otherSpaceId, organizationId, name: "Ops", createdByUserId: actor.userId },
      });
      const opsBot = await prisma.bot.create({
        data: { spaceId: otherSpaceId, userId: actor.userId, name: "Ops", color: "blue" },
      });
      // Open to every bot, with this bot held to one tool.
      await prisma.botMcpServer.create({
        data: {
          spaceId: otherSpaceId,
          botId: opsBot.id,
          serverId: calendar.id,
          userId: actor.userId,
          allowAllTools: false,
          allowedTools: ["list_events"],
        },
      });
      // An archived bot keeps its limits for when it is restored.
      const archived = await prisma.bot.create({
        data: {
          spaceId: otherSpaceId,
          userId: actor.userId,
          name: "Old",
          color: "red",
          archivedAt: new Date(),
        },
      });
      await prisma.botMcpServer.create({
        data: {
          spaceId: otherSpaceId,
          botId: archived.id,
          serverId: calendar.id,
          userId: actor.userId,
          allowAllTools: false,
          allowedTools: [],
        },
      });
      const rule = (spaceId: string, effect: string, tool: string) => ({
        spaceId,
        createdByUserId: actor.userId,
        effect,
        matchKind: "tool",
        matchValue: `mcp__calendar__${tool}`,
      });
      await prisma.actionApprovalRule.createMany({
        data: [
          rule(otherSpaceId, "require_approval", "create_event"),
          rule(otherSpaceId, "always_allow", "list_events"),
          rule(actor.spaceId, "always_allow", "delete_event"),
        ],
      });
      await prisma.userActionApprovalRule.createMany({
        data: [
          {
            userId: actor.userId,
            effect: "deny",
            matchKind: "tool",
            matchValue: "mcp__calendar__share",
          },
          {
            userId: actor.userId,
            effect: "always_allow",
            matchKind: "tool",
            matchValue: "mcp__calendar__invite",
          },
          {
            userId: actor.userId,
            effect: "deny",
            matchKind: "connection_tool",
            matchValue: connectionToolRuleValue({
              connectionId: calendar.id,
              connectionName: "Calendar",
              path: "events.delete",
            }),
          },
        ],
      });
    });

    const team = await runAsTenant(actor, () =>
      client().mcp.servers.addAccount({ id: calendar.id, name: "Team" }),
    );

    await runAsSystem("mcp accounts fixture", async () => {
      const assigned = await prisma.botMcpServer.findMany({
        where: { serverId: team.id },
        select: { spaceId: true, allowAllTools: true, allowedTools: true },
      });
      expect(assigned).toEqual(
        expect.arrayContaining([
          { spaceId: otherSpaceId, allowAllTools: false, allowedTools: ["list_events"] },
          { spaceId: otherSpaceId, allowAllTools: false, allowedTools: [] },
        ]),
      );
      expect(assigned).toHaveLength(2);
      const spaceRules = await prisma.actionApprovalRule.findMany({
        where: {
          createdByUserId: actor.userId,
          matchValue: { startsWith: "mcp__calendar-team__" },
        },
        select: { spaceId: true, effect: true, matchValue: true },
      });
      expect(spaceRules).toEqual([
        {
          spaceId: otherSpaceId,
          effect: "require_approval",
          matchValue: "mcp__calendar-team__create_event",
        },
      ]);
      const accountRules = await prisma.userActionApprovalRule.findMany({
        where: { userId: actor.userId, matchValue: { startsWith: "mcp__calendar-team__" } },
        select: { effect: true, matchValue: true },
      });
      expect(accountRules).toEqual([{ effect: "deny", matchValue: "mcp__calendar-team__share" }]);
      // A batch action's block names the server it runs through, so it follows to the account.
      const actionRules = await prisma.userActionApprovalRule.findMany({
        where: { userId: actor.userId, matchKind: "connection_tool" },
        select: { effect: true, matchValue: true },
      });
      expect(actionRules).toContainEqual({
        effect: "deny",
        matchValue: connectionToolRuleValue({
          connectionId: team.id,
          connectionName: team.name,
          path: "events.delete",
        }),
      });
    });
  });

  it("refuses an account of a local server whose arguments changed while it was added", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const config = {
        slug: "drive-args",
        name: "Drive args",
        transport: "stdio",
        command: "fake-drive-mcp",
        env: {},
      } as const;
      const drive = await rpc.mcp.servers.create({ ...config, args: ["--old"] });
      // The arguments change right after the add read them, before it locks the server.
      const load = secrets.load.bind(secrets);
      vi.spyOn(secrets, "load").mockImplementationOnce(async (...call) => {
        const plaintext = await load(...call);
        await rpc.mcp.servers.update({ id: drive.id, config: { ...config, args: ["--new"] } });
        return plaintext;
      });

      await expect(rpc.mcp.servers.addAccount({ id: drive.id, name: "Work" })).rejects.toThrow(
        "This MCP server changed. Try again.",
      );
      expect(await prisma.mcpServer.count({ where: { accountOfId: drive.id } })).toBe(0);
      const work = await rpc.mcp.servers.addAccount({ id: drive.id, name: "Work" });
      const row = await prisma.mcpServer.findUniqueOrThrow({
        where: { id: work.id },
        include: { secret: true },
      });
      const material = JSON.parse(await secrets.load(row.secret!.ciphertext, row.secret!.id));
      expect(material.args).toEqual(["--new"]);
    }));

  it("refuses an account of a local server whose stored arguments it cannot read", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const sheets = await rpc.mcp.servers.create({
        slug: "sheets",
        name: "Sheets",
        transport: "stdio",
        command: "fake-sheets-mcp",
        args: ["--token", "home-token"],
        env: {},
      });
      // Its secret is out of reach while legacy plaintext arguments are still on the row.
      const other = await runAsSystem("mcp accounts fixture", () =>
        prisma.space.create({
          data: {
            id: `mcp-accounts-other-${suffix}`,
            organizationId,
            name: "Other",
            isDefault: false,
            createdByUserId: actor.userId,
          },
        }),
      );
      const parent = await prisma.mcpServer.update({
        where: { id: sheets.id },
        data: { args: ["--stale"] },
      });
      await runAsSystem("mcp accounts fixture", () =>
        prisma.secret.update({ where: { id: parent.secretId! }, data: { spaceId: other.id } }),
      );

      await expect(rpc.mcp.servers.addAccount({ id: sheets.id, name: "Work" })).rejects.toThrow(
        "This MCP server changed. Try again.",
      );
      expect(await prisma.mcpServer.count({ where: { accountOfId: sheets.id } })).toBe(0);
    }));
});
