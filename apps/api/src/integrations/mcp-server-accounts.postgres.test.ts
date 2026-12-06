import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { EncryptedSecretStore, McpOAuthBroker, withSecretPersistence } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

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
          mcpStdioAllowedCommands: ["fake-drive-mcp"],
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

  it("adds an account of a local server with its command and arguments but its own environment", () =>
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
});
