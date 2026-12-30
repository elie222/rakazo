import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import {
  ConnectorRegistry,
  EncryptedSecretStore,
  lockMcpOAuthMaterial,
  McpOAuthBroker,
  McpOAuthClientRequiredError,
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
import { applyMoves, prepareMoves } from "../routes/mcp-server-accounts.js";
import { rehomeItemsLeaving } from "../spaces/name-claims.js";
import { loadMessagePage } from "../threads/thread-message-pages.js";
import { MCP_OAUTH_PENDING_MESSAGE } from "./mcp-servers.js";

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
  const client = (
    as: Actor = actor,
    store: RouterDeps["secrets"] = secrets,
    extra: Partial<RouterDeps> = {},
  ) =>
    createRouterClient(
      createRouter({
        prisma,
        secrets: store,
        mcpOAuth: new McpOAuthBroker(prisma, secrets),
        remoteConnectors: {
          resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        },
        events: { notify: vi.fn() },
        jobs: { enqueue: vi.fn(async () => undefined) },
        env: { webOrigin: "http://localhost:5173", defaultProvider: "fake", defaultModel: "fake" },
        dataDir: "/tmp/mcp-accounts-db-test",
        ...extra,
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

  it("recovers the originating Space only for a session owner who still belongs to it", async () => {
    const sessionId = randomUUID();
    const spaceId = randomUUID();
    const { userId } = actor;
    const lookup = () => runAsTenant(actor, () => client().mcp.oauth.sessionSpace({ sessionId }));
    await runAsSystem("seed browser callback fixture", async () => {
      await prisma.space.create({
        data: { id: spaceId, organizationId, name: "Callback", createdByUserId: userId },
      });
      const endpoint = "https://example.test/mcp";
      const server = await prisma.mcpServer.create({
        data: {
          spaceId,
          userId,
          name: "Callback",
          slug: "callback",
          transport: "streamable_http",
          endpoint,
        },
      });
      await prisma.mcpOAuthSession.create({
        data: {
          id: sessionId,
          userId,
          spaceId,
          serverId: server.id,
          endpoint,
          redirectUri: "https://example.test/callback",
          oauthCiphertext: "fixture",
        },
      });
    });
    expect(await lookup()).toBeNull();
    await runAsSystem("grant membership for the browser callback", async () => {
      const member = { organizationId, userId, createdAt: new Date() };
      await prisma.member.createMany({
        data: { ...member, id: randomUUID(), role: "owner" },
        skipDuplicates: true,
      });
      await prisma.spaceMember.create({ data: { ...member, id: randomUUID(), spaceId } });
    });
    expect(await lookup()).toBe(spaceId);
    await runAsSystem("simulate another user's session", () =>
      prisma.mcpOAuthSession.update({ where: { id: sessionId }, data: { userId: randomUUID() } }),
    );
    expect(await lookup()).toBeNull();
  });

  it("pins an unfinished sign-in to its card and grants only the new account to the requesting bot", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const endpoint = "https://gmailmcp.googleapis.com/mcp/v1";
      const parent = await rpc.mcp.servers.createForBots({
        config: {
          name: "Inbox",
          slug: "inbox",
          transport: "streamable_http",
          endpoint,
          headers: {},
        },
        botIds: [botIds[0]!],
      });
      const botId = botIds[1]!;
      const owner = { spaceId: actor.spaceId, userId: actor.userId, botId };
      const thread = await prisma.thread.create({ data: owner });

      const run = await prisma.run.create({
        data: {
          ...owner,
          threadId: thread.id,
          prompt: "Connect",
          trigger: "user",
          status: "completed",
        },
      });
      const createCard = (seq: number, accountParentId?: string) =>
        prisma.message.create({
          data: {
            threadId: thread.id,
            botId,
            runId: run.id,
            role: "bot",
            seq,
            blocks: [
              {
                kind: "app_connect",
                connectorId: "mcp_preset",
                provider: "gmail",
                name: "Gmail",
                description: "",
                logo: null,
                status: "pending",
                ...(accountParentId ? { accountParentId } : {}),
                requestedByUserId: actor.userId,
              },
            ],
          },
        });
      const message = await createCard(1, parent.id);
      const input = {
        id: parent.id,
        name: "Other",
        expectedEndpoint: endpoint,
        card: { threadId: thread.id, messageId: message.id },
      };
      await prisma.mcpServer.update({
        where: { id: parent.id },
        data: { endpoint: "https://moved.example.test/mcp" },
      });
      await expect(
        rpc.mcp.servers.addAccount({ id: parent.id, name: "Moved", card: input.card }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await prisma.mcpServer.update({ where: { id: parent.id }, data: { endpoint } });
      const child = await rpc.mcp.servers.addAccount(input);
      const read = () =>
        loadMessagePage(prisma, thread.id, undefined, 10, { messageId: message.id }, true);
      expect((await read()).messages[0]?.blocks).toMatchObject([{ accountServerId: child.id }]);
      const teammate = await runAsTenant({ ...actor, userId: "teammate" }, read);
      expect(teammate.messages).toEqual([]);
      expect(
        (await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).blocks,
      ).toMatchObject([{ accountServerId: child.id }]);
      await expect(
        rpc.mcp.servers.addAccount({ ...input, name: "Duplicate" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await prisma.mcpServer.count({ where: { accountOfId: parent.id } })).toBe(1);
      await expect(
        rpc.mcp.oauth.begin({
          serverId: child.id,
          expectedEndpoint: "https://other.example.test/mcp",
        }),
      ).rejects.toThrow(/address changed/);
      const mcpOAuth = new McpOAuthBroker(prisma, secrets);
      vi.spyOn(mcpOAuth, "begin").mockResolvedValue({ status: "already_connected" });
      await client(actor, secrets, { mcpOAuth }).mcp.oauth.begin({
        serverId: child.id,
        botId,
        expectedEndpoint: endpoint,
      });
      const assignments = await prisma.botMcpServer.findMany({
        where: { serverId: { in: [parent.id, child.id] } },
      });
      expect(
        assignments
          .filter((row) => row.serverId === child.id)
          .map((row) => row.botId)
          .sort(),
      ).toEqual([...botIds].sort());
      expect(
        assignments.filter((row) => row.serverId === parent.id).map((row) => row.botId),
      ).toEqual([botIds[0]]);
      await rpc.mcp.servers.remove({ id: child.id });
      const card = { ...input.card, botId, appProvider: "gmail" };
      const { oauth, servers } = client(actor, secrets, {
        mcpOAuth,
        connectors: new ConnectorRegistry([]),
      }).mcp;
      const request = { name: "Gmail", endpoint, card, offerSetup: true };
      vi.mocked(mcpOAuth.begin).mockRejectedValueOnce(
        new McpOAuthClientRequiredError(1, "https://accounts.google.com"),
      );
      await rpc.mcp.servers.addAccount({ id: parent.id, name: "2" });
      await rpc.mcp.servers.create({
        slug: "inbox-3",
        name: "Unrelated",
        transport: "streamable_http",
        endpoint: "https://other.example.test/mcp",
        headers: {},
      });
      const { server: replacement, setupRequired } = await servers.connect({
        ...request,
        account: { id: parent.id, addName: null },
      });
      expect(setupRequired).toBe(true);
      expect(replacement.oauthAuthorizationServer).toBe("https://accounts.google.com");
      expect(replacement.name).toBe(`${parent.name} (4)`);
      expect(replacement.accountOfId).toBe(parent.id);
      await expect(
        servers.connect({ ...request, account: { id: parent.id, editClient: true } }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      // Another tab already opened the parent's form before the replacement was bound.
      await expect(
        servers.update({
          id: parent.id,
          card,
          expectedRevision: parent.revision,
          config: {
            name: parent.name,
            slug: parent.slug,
            transport: "streamable_http",
            endpoint,
            headers: {},
            oauthClient: { clientId: "stale-client" },
          },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await prisma.mcpServer.findUniqueOrThrow({ where: { id: parent.id } })).toMatchObject({
        revision: parent.revision,
        secretId: null,
      });
      await expect(
        servers.connect({ ...request, account: { id: replacement.id, editClient: true } }),
      ).resolves.toMatchObject({ setupRequired: true, server: { id: replacement.id } });
      // Policy can change after setup opens but before the user submits a new client.
      const membership = { spaceId: actor.spaceId, userId: actor.userId };
      const original = await runAsSystem("restrict tools during setup", async () => {
        const original = await prisma.spaceMember.findFirst({ where: membership });
        await prisma.spaceMember.updateMany({ where: membership, data: { role: "member" } });
        await prisma.spacePolicy.create({
          data: { spaceId: actor.spaceId, restrictTools: true, allowedTools: [] },
        });
        return original;
      });
      try {
        await expect(
          servers.connect({ ...request, account: { id: replacement.id, editClient: true } }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(
          servers.update({
            id: replacement.id,
            card,
            expectedRevision: replacement.revision,
            config: {
              name: replacement.name,
              slug: replacement.slug,
              transport: "streamable_http",
              endpoint,
              headers: {},
              oauthClient: { clientId: "blocked-client" },
            },
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(
          await prisma.mcpServer.findUniqueOrThrow({ where: { id: replacement.id } }),
        ).toMatchObject({ revision: replacement.revision, secretId: null });
      } finally {
        await runAsSystem("restore tool policy", async () => {
          await prisma.spacePolicy.delete({ where: { spaceId: actor.spaceId } });
          if (original)
            await prisma.spaceMember.updateMany({
              where: membership,
              data: { role: original.role },
            });
        });
      }
      await expect(
        servers.connect({
          ...request,
          endpoint: "https://changed.example.test/mcp",
          account: { id: replacement.id, editClient: true },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        (await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).blocks,
      ).toMatchObject([{ accountServerId: replacement.id }]);
      await expect(oauth.begin({ serverId: replacement.id, card })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const row = await prisma.mcpServer.findUniqueOrThrow({ where: { id: replacement.id } });
      const summary = await mcpOAuth.summaryFor(row, actor);
      vi.spyOn(mcpOAuth, "summaryFor").mockResolvedValue({ ...summary, status: "connected" });
      vi.mocked(mcpOAuth.begin).mockClear();
      await expect(oauth.begin({ serverId: parent.id, card })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await prisma.botMcpServer.count({ where: { botId, serverId: parent.id } })).toBe(0);
      expect(mcpOAuth.begin).not.toHaveBeenCalled();
      vi.spyOn(mcpOAuth, "complete")
        .mockResolvedValueOnce({
          serverId: parent.id,
          revision: parent.revision,
          botId: null,
          card,
        })
        .mockResolvedValue({
          serverId: row.id,
          revision: row.revision,
          botId: null,
          card,
        });
      await expect(
        oauth.complete({ sessionId: "obsolete", code: "code", state: "state" }),
      ).resolves.toEqual({ ok: true, cardError: expect.any(String) });
      expect(await prisma.botMcpServer.count({ where: { botId, serverId: parent.id } })).toBe(0);
      expect(await prisma.run.count({ where: { threadId: thread.id, trigger: "follow_up" } })).toBe(
        0,
      );
      await oauth.complete({ sessionId: "session", code: "code", state: "state" });
      expect(
        (await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).blocks,
      ).toMatchObject([{ status: "connected", accountServerId: row.id }]);
      expect(await prisma.botMcpServer.count({ where: { botId, serverId: row.id } })).toBe(1);
      const runs = await prisma.run.findMany({
        where: { threadId: thread.id, trigger: "follow_up" },
        omit: { prompt: false },
      });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.prompt).toContain(row.name);
      expect(runs[0]?.prompt).toContain(row.slug);
      const picker = await createCard(10, parent.id);
      const select = {
        ...request,
        card: { ...card, messageId: picker.id },
        account: { id: row.id },
      };
      await expect(
        servers.connect({ ...select, account: { id: row.id, editClient: true } }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      vi.mocked(mcpOAuth.summaryFor).mockResolvedValue(summary);
      await expect(servers.connect(select)).rejects.toMatchObject({ code: "CONFLICT" });
      vi.mocked(mcpOAuth.summaryFor).mockResolvedValue({ ...summary, status: "connected" });
      vi.mocked(mcpOAuth.begin).mockResolvedValue({ status: "already_connected" });
      await expect(servers.connect(select)).resolves.toMatchObject({
        server: { id: row.id },
        signIn: { status: "already_connected" },
      });
      expect(
        (await prisma.message.findUniqueOrThrow({ where: { id: picker.id } })).blocks,
      ).toMatchObject([{ status: "connected", accountServerId: row.id }]);
      expect(await prisma.botMcpServer.count({ where: { botId, serverId: parent.id } })).toBe(0);
      vi.mocked(mcpOAuth.begin).mockResolvedValue({ status: "authorization_not_requested" });
      for (const credential of [{ hasBearerToken: true }, { hasRequestHeaders: true }]) {
        const next = await createCard("hasBearerToken" in credential ? 2 : 3, parent.id);
        vi.mocked(mcpOAuth.summaryFor).mockResolvedValue({ ...summary, ...credential });
        expect(
          (await oauth.begin({ serverId: parent.id, card: { ...card, messageId: next.id } }))
            .status,
        ).toBe("already_connected");
      }
      // An ordinary member cannot probe a shared server. Its headers do not prove access.
      const member = { organizationId, userId: actor.userId };
      const shared = await runAsSystem("seed shared sign-in", async () => {
        await prisma.member.upsert({
          where: { organizationId_userId: member },
          update: { role: "member" },
          create: { ...member, id: randomUUID(), role: "member", createdAt: new Date() },
        });
        return prisma.mcpServer.create({
          data: {
            organizationId,
            name: "Shared",
            slug: "shared",
            transport: "streamable_http",
            endpoint,
          },
        });
      });
      try {
        const sharedCard = await createCard(4);
        vi.mocked(mcpOAuth.summaryFor).mockResolvedValue({
          ...summary,
          status: "none",
          hasRequestHeaders: true,
        });
        await expect(
          oauth.begin({ serverId: shared.id, card: { ...card, messageId: sharedCard.id } }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      } finally {
        await runAsSystem("restore organization fixture", async () => {
          await prisma.mcpServer.delete({ where: { id: shared.id } });
          await prisma.member.update({
            where: { organizationId_userId: member },
            data: { role: "owner" },
          });
        });
      }
    }));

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
        oauthClient: { clientId: "sales-client" },
      });
      expect(sales).toMatchObject({
        accountOfId: crm.id,
        headerKeys: ["X-Api-Key"],
        oauthClientId: "sales-client",
      });
      const row = await prisma.mcpServer.findUniqueOrThrow({
        where: { id: sales.id },
        include: { availableIn: true, secret: true },
      });
      expect(row).toMatchObject({
        allSpaces: false,
        availableIn: [],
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
      const drive = await rpc.mcp.servers.create({
        slug: "files",
        name: "Files",
        transport: "streamable_http",
        endpoint: "https://files.example.test/mcp",
        headers: {},
      });
      await prisma.mcpServer.update({ where: { id: drive.id }, data: { enabled: false } });

      const team = await rpc.mcp.servers.addAccount({ id: drive.id, name: "Team" });
      expect(team).toMatchObject({ accountOfId: drive.id, enabled: false });
    }));

  it("refuses a member an account in a Space that limits tools, as it would a new server", async () => {
    const notes = await runAsTenant(actor, () =>
      client().mcp.servers.create({
        slug: "vault-notes",
        name: "Vault notes",
        transport: "streamable_http",
        endpoint: "https://vault-notes.example.test/mcp",
        headers: {},
      }),
    );
    // The Space allows the server by its id; the account would be another one. Only an owner
    // may add a tool there, so the member is no owner for this check.
    const membership = { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } };
    const before = await runAsSystem("read the member's role", () =>
      prisma.spaceMember.findUnique({ where: membership }),
    );
    try {
      await runAsSystem("limit the Space's tools", async () => {
        await prisma.spaceMember.upsert({
          where: membership,
          update: { role: "member" },
          create: {
            id: `${actor.userId}-${actor.spaceId}`,
            organizationId,
            spaceId: actor.spaceId,
            userId: actor.userId,
            role: "member",
            createdAt: new Date(),
          },
        });
        await prisma.spacePolicy.create({
          data: { spaceId: actor.spaceId, restrictTools: true, allowedTools: [`mcp:${notes.id}`] },
        });
      });
      await expect(
        runAsTenant(actor, () => client().mcp.servers.addAccount({ id: notes.id, name: "Team" })),
      ).rejects.toThrow("This Space's owner hasn't allowed this tool");
      const accounts = await runAsSystem("count accounts", () =>
        prisma.mcpServer.count({ where: { accountOfId: notes.id } }),
      );
      expect(accounts).toBe(0);
    } finally {
      await runAsSystem("lift the Space's limit", async () => {
        await prisma.spacePolicy.deleteMany({ where: { spaceId: actor.spaceId } });
        if (before)
          await prisma.spaceMember.update({ where: membership, data: { role: before.role } });
        else
          await prisma.spaceMember.deleteMany({
            where: { spaceId: actor.spaceId, userId: actor.userId },
          });
      });
    }
  });

  it("brings the member's bots and stricter rules from every Space, never a standing allow", async () => {
    const agenda = await runAsTenant(actor, () =>
      client().mcp.servers.create({
        slug: "agenda",
        name: "Agenda",
        transport: "streamable_http",
        endpoint: "https://agenda.example.test/mcp",
        headers: {},
      }),
    );
    // The server reaches another Space, where the member has a bot on it and rules for it.
    await runAsSystem("mcp accounts fixture", async () => {
      const opsBot = await prisma.bot.create({
        data: { spaceId: otherSpaceId, userId: actor.userId, name: "Ops", color: "blue" },
      });
      // Open to every bot, with this bot held to one tool.
      await prisma.botMcpServer.create({
        data: {
          spaceId: otherSpaceId,
          botId: opsBot.id,
          serverId: agenda.id,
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
          serverId: agenda.id,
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
        matchValue: `mcp__agenda__${tool}`,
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
            matchValue: "mcp__agenda__share",
          },
          {
            userId: actor.userId,
            effect: "always_allow",
            matchKind: "tool",
            matchValue: "mcp__agenda__invite",
          },
          {
            userId: actor.userId,
            effect: "deny",
            matchKind: "connection_tool",
            matchValue: connectionToolRuleValue({
              connectionId: agenda.id,
              connectionName: "Agenda",
              path: "events.delete",
            }),
          },
        ],
      });
    });

    const team = await runAsTenant(actor, () =>
      client().mcp.servers.addAccount({ id: agenda.id, name: "Team" }),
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
          matchValue: { startsWith: "mcp__agenda-team__" },
        },
        select: { spaceId: true, effect: true, matchValue: true },
      });
      expect(spaceRules).toEqual([
        {
          spaceId: otherSpaceId,
          effect: "require_approval",
          matchValue: "mcp__agenda-team__create_event",
        },
      ]);
      const accountRules = await prisma.userActionApprovalRule.findMany({
        where: { userId: actor.userId, matchValue: { startsWith: "mcp__agenda-team__" } },
        select: { effect: true, matchValue: true },
      });
      expect(accountRules).toEqual([{ effect: "deny", matchValue: "mcp__agenda-team__share" }]);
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

  it("locks both connectors before moving an account while a replacement selects both", () =>
    runAsTenant(actor, async () => {
      const rpc = client();
      const config = {
        slug: "move-lock",
        name: "Move",
        transport: "streamable_http" as const,
        endpoint: "https://before.example.test/mcp",
        headers: {},
      };
      const parent = await rpc.mcp.servers.create(config);
      const account = await rpc.mcp.servers.addAccount({ id: parent.id, name: "Team" });
      const ids = [parent.id, account.id];
      let replacement: Promise<unknown> | undefined;
      const moving = prisma.$extends({
        query: {
          mcpServer: {
            async update({ args, query }) {
              if (args.where.id === account.id && args.data.endpoint) {
                const unlocked =
                  await prisma.$queryRaw`SELECT id FROM mcp_servers WHERE id = ANY(${ids}::text[]) FOR SHARE SKIP LOCKED`;
                expect(unlocked).toEqual([]);
                replacement = rpc.mcp.assignments.replace({
                  botId: botIds[1]!,
                  assignments: ids.map((serverId) => ({ serverId })),
                });
                replacement.catch(() => undefined);
              }
              return query(args);
            },
          },
        },
      }) as PrismaClient;
      const endpoint = "https://after.example.test/mcp";
      await client(actor, secrets, { prisma: moving }).mcp.servers.update({
        id: parent.id,
        config: { ...config, endpoint },
      });
      expect(await replacement).toHaveLength(2);
      expect(await prisma.mcpServer.count({ where: { id: { in: ids }, endpoint } })).toBe(2);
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
      const home = await rpc.mcp.servers.addAccount({
        id: drive.id,
        name: "Home",
        oauthClient: { clientId: "home-client" },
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
      // An unbound client is dropped when its account moves to a new address.
      expect(await prisma.mcpServer.findUniqueOrThrow({ where: { id: home.id } })).toMatchObject({
        endpoint: "https://files.example.test/mcp",
        secretId: null,
      });

      // Credentials typed into a form opened before the move were meant for the old address.
      await expect(
        rpc.mcp.servers.update({
          id: work.id,
          config: { ...config, slug: work.slug, headers: { Authorization: "Bearer old" } },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        rpc.mcp.servers.update({
          id: work.id,
          config: { ...config, slug: work.slug, secret: "token-for-the-old-address" },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        rpc.mcp.servers.addAccount({
          id: drive.id,
          name: "Stale",
          headers: { Authorization: "Bearer old" },
          expectedEndpoint: config.endpoint,
          expectedTransport: config.transport,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      // A chat card starts OAuth immediately after adding the account, before it has credentials.
      await expect(
        rpc.mcp.servers.addAccount({
          id: drive.id,
          name: "From chat",
          headers: {},
          expectedEndpoint: config.endpoint,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      // A rename without credentials still saves; the account keeps its server's address.
      const renamed = await rpc.mcp.servers.update({
        id: work.id,
        config: { ...config, slug: work.slug, name: "Drive (Office)" },
      });
      expect(renamed).toMatchObject({
        name: "Drive (Office)",
        transport: "sse",
        endpoint: "https://files.example.test/mcp",
      });
    }));
  it("refuses moving a server whose account a Space the member doesn't own allows", async () => {
    const config = {
      slug: "maps",
      name: "Maps",
      transport: "streamable_http" as const,
      endpoint: "https://maps.example.test/mcp",
      headers: {},
    };
    const { maps, team } = await runAsTenant(actor, async () => {
      const maps = await client().mcp.servers.create(config);
      return { maps, team: await client().mcp.servers.addAccount({ id: maps.id, name: "Team" }) };
    });
    // Only the account is allowed there, and it would move with its server.
    await runAsSystem("limit the other Space's tools", () =>
      prisma.spacePolicy.create({
        data: { spaceId: otherSpaceId, restrictTools: true, allowedTools: [`mcp:${team.id}`] },
      }),
    );
    try {
      const moved = { ...config, endpoint: "https://elsewhere.example.test/mcp" };
      await expect(
        runAsTenant(actor, () => client().mcp.servers.update({ id: maps.id, config: moved })),
      ).rejects.toThrow("This Space's owner hasn't allowed this tool");
      const kept = await runAsSystem("read the account", () =>
        prisma.mcpServer.findUniqueOrThrow({ where: { id: team.id } }),
      );
      expect(kept.endpoint).toBe(config.endpoint);
    } finally {
      await runAsSystem("lift the other Space's limit", () =>
        prisma.spacePolicy.delete({ where: { spaceId: otherSpaceId } }),
      );
    }
  });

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
    const probe = vi.fn(async () => ({ status: "ok" as const }));
    await runAsTenant(elsewhere, async () => {
      const rpc = client(elsewhere, secrets, { mcp: { probe } } as unknown as Partial<RouterDeps>);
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
      // Checked in its own Space, where it waits for a sign-in at the new address.
      healthMessage: MCP_OAUTH_PENDING_MESSAGE,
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
