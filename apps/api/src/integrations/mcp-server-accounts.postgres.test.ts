import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { EncryptedSecretStore, McpOAuthBroker, withSecretPersistence } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { applyMoves, prepareMoves } from "../routes/mcp-server-accounts.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("MCP server accounts (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let actor: Actor;
  let botIds: string[];
  let otherSpaceId: string;
  const suffix = randomUUID();
  const organizationId = `mcp-accounts-org-${suffix}`;
  const secrets = new EncryptedSecretStore("fake-mcp-accounts-test-encryption-key");
  const client = (as: Actor = actor) =>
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
        env: { webOrigin: "http://localhost:5173", defaultProvider: "fake", defaultModel: "fake" },
        dataDir: "/tmp/mcp-accounts-db-test",
      } as unknown as RouterDeps),
      { context: { actor: as } },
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
          emailVerified: false,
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
      otherSpaceId = `mcp-accounts-other-space-${suffix}`;
      await prisma.space.create({
        data: { id: otherSpaceId, organizationId, name: "Home", createdByUserId: userId },
      });
      botIds = await Promise.all(
        ["Mail", "Research"].map(
          async (name) =>
            (await prisma.bot.create({ data: { spaceId, userId, name, color: "blue" } })).id,
        ),
      );
      actor = { spaceId, userId, email: `${userId}@example.test`, isDeploymentOwner: false };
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

  it("moves the accounts with their server's address, leaving their sign-ins behind", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const config = {
        slug: "drive",
        name: "Drive",
        transport: "streamable_http" as const,
        endpoint: "https://drive.example.test/mcp",
        headers: {},
      };
      const drive = await rpc.mcp.servers.create(config);
      const work = await rpc.mcp.servers.addAccount({
        id: drive.id,
        name: "Work",
        oauthClient: { clientId: "work-client" },
      });
      // The account signed in: its client is bound to the authorization server that issued it.
      const stored = await secrets.put(
        JSON.stringify({
          oauthClient: {
            client_id: "work-client",
            authorization_server: "https://auth.example.test/",
          },
          oauth: { tokens: { access_token: "work-access", token_type: "Bearer" } },
        }),
        {
          operationId: "test",
          traceId: "test",
          spaceId: actor.spaceId,
          userId: actor.userId,
          signal: new AbortController().signal,
        },
      );
      await prisma.secret.create({
        data: { id: stored.id, userId: actor.userId, kind: "mcp", ciphertext: stored.ciphertext },
      });
      await prisma.mcpServer.update({ where: { id: work.id }, data: { secretId: stored.id } });

      // An account cannot be pointed somewhere else on its own.
      await expect(
        rpc.mcp.servers.update({
          id: work.id,
          config: { ...config, slug: work.slug, name: work.name, endpoint: "https://x.test/mcp" },
        }),
      ).rejects.toThrow("This account uses its server's address. Change it on the server.");

      // A save that keeps the address leaves the accounts as they are.
      await rpc.mcp.servers.update({ id: drive.id, config: { ...config, name: "Files" } });
      await rpc.mcp.servers.update({
        id: drive.id,
        config: { ...config, transport: "sse", endpoint: "https://files.example.test/mcp" },
      });

      const moved = await prisma.mcpServer.findUniqueOrThrow({
        where: { id: work.id },
        include: { secret: true },
      });
      expect(moved).toMatchObject({
        transport: "sse",
        endpoint: "https://files.example.test/mcp",
        revision: work.revision + 1,
        healthStatus: "unknown",
      });
      const material = JSON.parse(await secrets.load(moved.secret!.ciphertext, moved.secret!.id));
      expect(material).toEqual({
        oauthClient: {
          client_id: "work-client",
          authorization_server: "https://auth.example.test/",
        },
      });
      expect(await prisma.secret.count({ where: { id: stored.id } })).toBe(0);
    }));
  it("keeps an account's credential when it cannot be read, and moves an account added since", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const config = {
        slug: "calendar",
        name: "Calendar",
        transport: "streamable_http" as const,
        endpoint: "https://calendar.example.test/mcp",
        headers: {},
      };
      const calendar = await rpc.mcp.servers.create(config);
      const existing = await prisma.mcpServer.findUniqueOrThrow({ where: { id: calendar.id } });
      const next = {
        ...config,
        description: "",
        enabled: true,
        endpoint: "https://events.example.test/mcp",
      };
      // Prepared while the server had no accounts, so an account added since is not among them.
      const prepared = await prepareMoves({ prisma, secrets }, actor, existing, next, true);
      expect(prepared).toEqual([]);
      await rpc.mcp.servers.addAccount({
        id: calendar.id,
        name: "Work",
        oauthClient: { clientId: "work-client" },
      });
      expect(
        await prisma.$transaction((tx) => applyMoves(tx, actor, calendar.id, prepared)),
      ).toBeNull();

      // A secret store that fails to read fails the move instead of dropping the credential.
      const unreadable = {
        load: async () => {
          throw new Error("Secret store unavailable");
        },
        put: secrets.put.bind(secrets),
      } as unknown as RouterDeps["secrets"];
      await expect(
        prepareMoves({ prisma, secrets: unreadable }, actor, existing, next, true),
      ).rejects.toThrow("Secret store unavailable");
    }));
  it("leaves no account copy behind when another account's write fails", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const config = {
        slug: "notes",
        name: "Notes",
        transport: "streamable_http" as const,
        endpoint: "https://notes.example.test/mcp",
        headers: {},
      };
      const notes = await rpc.mcp.servers.create(config);
      for (const name of ["Work", "Home"]) {
        const account = await rpc.mcp.servers.addAccount({ id: notes.id, name });
        // A client bound to its authorization server follows the account to the new address.
        const stored = await secrets.put(
          JSON.stringify({
            oauthClient: { client_id: name, authorization_server: "https://auth.example.test/" },
          }),
          {
            operationId: "test",
            traceId: "test",
            spaceId: actor.spaceId,
            userId: actor.userId,
            signal: new AbortController().signal,
          },
        );
        await prisma.secret.create({
          data: { id: stored.id, userId: actor.userId, kind: "mcp", ciphertext: stored.ciphertext },
        });
        await prisma.mcpServer.update({ where: { id: account.id }, data: { secretId: stored.id } });
      }
      const existing = await prisma.mcpServer.findUniqueOrThrow({ where: { id: notes.id } });
      const written: string[] = [];
      const deleted: string[] = [];
      let puts = 0;
      const failing = {
        load: secrets.load.bind(secrets),
        isRemote: () => true,
        put: async (...args: Parameters<typeof secrets.put>) => {
          if (++puts === 2) throw new Error("Secret store unavailable");
          const stored = await secrets.put(...args);
          written.push(stored.ciphertext);
          return stored;
        },
        delete: async (ref: string) => {
          deleted.push(ref);
        },
      } as unknown as RouterDeps["secrets"];
      await expect(
        prepareMoves(
          { prisma, secrets: failing },
          actor,
          existing,
          {
            ...config,
            description: "",
            enabled: true,
            endpoint: "https://pages.example.test/mcp",
          },
          true,
        ),
      ).rejects.toThrow("Secret store unavailable");
      expect(written).toHaveLength(1);
      expect(deleted).toEqual(written);
    }));
  it("moves an account kept to its own Space when its server moves from another Space", async () => {
    const config = {
      slug: "docs",
      name: "Docs",
      transport: "streamable_http" as const,
      endpoint: "https://docs.example.test/mcp",
      headers: {},
    };
    const { docs, work } = await runAsTenant(actor, async () => {
      const rpc = client();
      const docs = await rpc.mcp.servers.create(config);
      const work = await rpc.mcp.servers.addAccount({
        id: docs.id,
        name: "Work",
        oauthClient: { clientId: "work-client" },
      });
      return { docs, work };
    });
    // The account and its credential, a client bound to its authorization server, are kept to
    // the Space they were added in.
    const before = await runAsSystem("mcp accounts fixture", async () => {
      const stored = await secrets.put(
        JSON.stringify({
          oauthClient: {
            client_id: "work-client",
            authorization_server: "https://auth.example.test/",
          },
        }),
        {
          operationId: "test",
          traceId: "test",
          spaceId: actor.spaceId,
          userId: actor.userId,
          signal: new AbortController().signal,
        },
      );
      await prisma.secret.create({
        data: {
          id: stored.id,
          userId: actor.userId,
          spaceId: actor.spaceId,
          kind: "mcp",
          ciphertext: stored.ciphertext,
        },
      });
      return prisma.mcpServer.update({
        where: { id: work.id },
        data: { allSpaces: false, secretId: stored.id },
      });
    });

    const elsewhere = { ...actor, spaceId: otherSpaceId };
    await runAsTenant(elsewhere, async () => {
      const rpc = client(elsewhere);
      expect((await rpc.mcp.servers.list()).map((server) => server.id)).not.toContain(work.id);
      await rpc.mcp.servers.update({
        id: docs.id,
        config: { ...config, endpoint: "https://papers.example.test/mcp" },
      });
    });

    const moved = await runAsSystem("mcp accounts fixture", () =>
      prisma.mcpServer.findUniqueOrThrow({ where: { id: work.id }, include: { secret: true } }),
    );
    expect(moved).toMatchObject({
      endpoint: "https://papers.example.test/mcp",
      revision: before.revision + 1,
      secret: { spaceId: actor.spaceId },
    });
    expect(moved.secretId).not.toBe(before.secretId);
    const material = JSON.parse(await secrets.load(moved.secret!.ciphertext, moved.secret!.id));
    expect(material).toEqual({
      oauthClient: { client_id: "work-client", authorization_server: "https://auth.example.test/" },
    });
    expect(
      await runAsSystem("mcp accounts fixture", () =>
        prisma.secret.count({ where: { id: before.secretId! } }),
      ),
    ).toBe(0);
  });
});
