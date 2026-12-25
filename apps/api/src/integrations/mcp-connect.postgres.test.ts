import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import {
  EncryptedSecretStore,
  McpOAuthBroker,
  mcpPresetCatalogItems,
  withSecretPersistence,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { spaceToolKey } from "@rakazo/contracts";
import { directMcpConnection, mcpPresetForEndpoint } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!enabled)("MCP catalog connect (PostgreSQL, offline providers)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let actor: Actor;
  let botId: string;
  let mcpOAuth: McpOAuthBroker;
  const suffix = randomUUID();
  const organizationId = `mcp-connect-org-${suffix}`;
  const secrets = new EncryptedSecretStore("fake-mcp-connect-test-encryption-key");
  const client = (broker = mcpOAuth) =>
    createRouterClient(
      createRouter({
        prisma,
        secrets,
        mcpOAuth: broker,
        remoteConnectors: {
          resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        },
        events: { notify: vi.fn() },
        jobs: { enqueue: vi.fn(async () => undefined) },
        env: {
          webOrigin: "http://localhost:5173",
          defaultProvider: "fake",
          defaultModel: "fake",
        },
        dataDir: "/tmp/mcp-connect-db-test",
      } as unknown as RouterDeps),
      { context: { actor } },
    );
  const asActor = (fn: () => Promise<void>) => () => runAsTenant(actor, fn);
  const servers = () =>
    prisma.mcpServer.findMany({ where: { userId: actor.userId }, orderBy: { createdAt: "asc" } });
  const assignments = () => prisma.botMcpServer.findMany({ where: { botId } });

  beforeAll(() =>
    runAsSystem("mcp connect fixture", async () => {
      db = createDb(process.env.DATABASE_URL!);
      prisma = withSecretPersistence(db.prisma, secrets);
      mcpOAuth = new McpOAuthBroker(prisma, secrets);
      const userId = `mcp-connect-user-${suffix}`;
      const spaceId = `mcp-connect-space-${suffix}`;
      await prisma.user.create({
        data: {
          id: userId,
          name: "Connect Test",
          email: `${userId}@example.test`,
          emailVerified: false,
        },
      });
      await prisma.organization.create({
        data: {
          id: organizationId,
          name: "Connect Test",
          slug: organizationId,
          createdAt: new Date(),
        },
      });
      await prisma.member.create({
        data: { id: randomUUID(), userId, organizationId, role: "member", createdAt: new Date() },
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
      botId = (
        await prisma.bot.create({ data: { spaceId, userId, name: "Researcher", color: "blue" } })
      ).id;
      actor = { spaceId, userId, email: `${userId}@example.test`, isDeploymentOwner: false };
    }),
  );
  beforeEach(() =>
    runAsSystem("mcp connect fixture", async () => {
      vi.restoreAllMocks();
      await prisma.mcpServer.deleteMany({ where: { userId: actor.userId } });
    }),
  );
  afterAll(() =>
    runAsSystem("mcp connect fixture", async () => {
      if (prisma) {
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: actor?.userId } });
        await prisma.$disconnect();
        await db.pool.end();
      }
      await secrets.close();
    }),
  );

  it(
    "skips an older blocked personal server at the shared endpoint",
    asActor(async () => {
      const endpoint = "https://mcp.paper.design";
      const config = { name: "Shared", slug: "shared", transport: "streamable_http", endpoint };
      await prisma.mcpServer.create({
        data: { ...config, userId: actor.userId, spaceId: actor.spaceId, createdAt: new Date(0) },
      });
      const shared = await runAsSystem("share the same endpoint", async () => {
        await prisma.organization.update({
          where: { id: organizationId },
          data: { allowPersonalMcp: false },
        });
        return prisma.mcpServer.create({ data: { ...config, organizationId } });
      });
      try {
        const rpc = client();
        const list = await rpc.mcp.servers.list();
        expect(list).toHaveLength(2);
        expect(directMcpConnection({ url: endpoint }, list).server?.id).toBe(shared.id);
        const result = await rpc.mcp.servers.connect({ name: config.name, endpoint });
        expect(result.server.id).toBe(shared.id);
      } finally {
        await runAsSystem("restore connection policy", async () => {
          await prisma.mcpServer.delete({ where: { id: shared.id } });
          await prisma.organization.update({
            where: { id: organizationId },
            data: { allowPersonalMcp: true },
          });
        });
      }
    }),
  );

  it(
    "requires a review before a direct sign-in activates an unfinished server for all bots",
    asActor(async () => {
      const endpoint = "https://mcp.paper.design/";
      const existing = await prisma.mcpServer.create({
        data: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          name: "Shared design",
          slug: "design",
          transport: "streamable_http",
          endpoint,
          allSpaces: true,
          allBots: true,
        },
      });
      const begin = vi.spyOn(mcpOAuth, "begin");
      await expect(client().mcp.servers.connect({ name: "Design", endpoint })).rejects.toThrow(
        /Review who can use/,
      );
      expect(begin).not.toHaveBeenCalled();
      expect(await servers()).toMatchObject([{ id: existing.id, allBots: true, allSpaces: true }]);
    }),
  );

  it(
    "requires the same access review when a chat card selects a shared account",
    asActor(async () => {
      const endpoint = "https://mcp.paper.design";
      const server = await prisma.mcpServer.create({
        data: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          name: "Designs",
          slug: "designs",
          transport: "streamable_http",
          endpoint,
          allBots: true,
        },
      });
      const owner = { spaceId: actor.spaceId, userId: actor.userId, botId };
      const thread = await prisma.thread.create({ data: owner });
      const threadId = thread.id;
      const task = await prisma.task.create({
        data: { ...owner, threadId, prompt: "Connect", status: "completed" },
      });
      const run = await prisma.run.create({
        data: { ...owner, threadId, taskId: task.id, trigger: "user", status: "completed" },
      });
      const block = {
        kind: "app_connect",
        connectorId: "mcp_preset",
        provider: "paper-design",
        name: "Paper",
        description: "",
        logo: null,
        status: "pending",
        accountParentId: server.id,
        requestedByUserId: actor.userId,
      };
      const message = await prisma.message.create({
        data: { threadId, botId, runId: run.id, role: "bot", seq: 1, blocks: [block] },
      });
      const card = { threadId, messageId: message.id, botId, appProvider: block.provider };
      const begin = vi.spyOn(mcpOAuth, "begin").mockResolvedValue({
        status: "authorization_required",
        sessionId: "session",
        authorizationUrl: "https://auth.example.test/authorize",
      });
      const rpc = client();
      const request = { card, endpoint, name: block.name, account: { id: server.id } };
      await expect(rpc.mcp.servers.connect(request)).rejects.toThrow(/Review who can use/);
      await expect(rpc.mcp.oauth.begin({ serverId: server.id, card })).rejects.toThrow(
        /Review who can use/,
      );
      const approval = await prisma.message.create({
        data: {
          threadId,
          botId,
          runId: run.id,
          role: "bot",
          seq: 2,
          blocks: [
            {
              kind: "mcp_approval",
              name: block.name,
              serverId: server.id,
              transport: "streamable_http",
              endpoint,
              needsOAuth: true,
              status: "pending",
            },
          ],
        },
      });
      await expect(
        rpc.mcp.oauth.begin({
          serverId: server.id,
          card: { threadId, botId, messageId: approval.id },
        }),
      ).rejects.toThrow(/Review who can use/);
      await expect(
        rpc.mcp.servers.connect({ ...request, account: { id: server.id, addName: "Other" } }),
      ).rejects.toThrow(/Review who can use/);
      expect(await servers()).toHaveLength(1);
      expect(begin).not.toHaveBeenCalled();
      // A separate sign-in from the settings that show the saved access is still available.
      await expect(rpc.mcp.oauth.begin({ serverId: server.id })).resolves.toMatchObject({
        status: "authorization_required",
      });

      // After narrowing the parent, a second account from this chat must not inherit another bot.
      const other = await prisma.bot.create({
        data: { spaceId: actor.spaceId, userId: actor.userId, name: "Other", color: "blue" },
      });
      await rpc.mcp.servers.agents({ id: server.id, allBots: false, botIds: [other.id] });
      const added = await rpc.mcp.servers.connect({
        ...request,
        account: { id: server.id, addName: "Other" },
      });
      expect(added.server.accountOfId).toBe(server.id);
      expect(await prisma.botMcpServer.findMany({ where: { botId: other.id } })).toMatchObject([
        { serverId: server.id },
      ]);
      expect(await assignments()).toEqual([]);
    }),
  );

  it(
    "keeps a direct preset in the current space with only the explicitly chosen bots across retries",
    asActor(async () => {
      vi.spyOn(mcpOAuth, "begin").mockResolvedValue({
        status: "authorization_required",
        sessionId: "session-1",
        authorizationUrl: "https://auth.example.test/authorize",
      });
      const rpc = client();
      const input = { name: "Design", endpoint: "https://mcp.paper.design" };
      const { server } = await rpc.mcp.servers.connect(input);
      expect(await servers()).toMatchObject([
        { id: server.id, spaceId: actor.spaceId, allSpaces: false, allBots: false },
      ]);
      expect(await assignments()).toEqual([]);
      await rpc.mcp.servers.agents({ id: server.id, allBots: false, botIds: [botId] });
      const again = await rpc.mcp.servers.connect({ ...input, endpoint: `${input.endpoint}/` });
      expect(again.server.id).toBe(server.id);
      expect(await assignments()).toMatchObject([{ serverId: server.id }]);
      expect(await servers()).toMatchObject([{ allSpaces: false, allBots: false }]);
    }),
  );

  it(
    "keeps direct sign-in pending until the callback, even across API processes in a restricted Space",
    asActor(async () => {
      const { spaceId, userId } = actor;
      const endpoint = "https://mcp.paper.design";
      const issuer = "https://auth.example.test";
      const broker = () =>
        new McpOAuthBroker(prisma, secrets, {
          resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
          fetch: async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            switch (url.pathname) {
              case "/":
                return new Response(null, {
                  status: 401,
                  headers: {
                    "WWW-Authenticate": `Bearer resource_metadata="${endpoint}/.well-known/oauth-protected-resource"`,
                  },
                });
              case "/.well-known/oauth-protected-resource":
                return Response.json({ resource: endpoint, authorization_servers: [issuer] });
              case "/.well-known/oauth-authorization-server":
                return Response.json({
                  issuer,
                  authorization_endpoint: `${issuer}/authorize`,
                  token_endpoint: `${issuer}/token`,
                  registration_endpoint: `${issuer}/register`,
                  response_types_supported: ["code"],
                  code_challenge_methods_supported: ["S256"],
                });
              case "/register":
                return Response.json(
                  { ...(await request.json()), client_id: "test-client" },
                  { status: 201 },
                );
              case "/token": {
                const code = new URLSearchParams(await request.text()).get("code");
                if (code === "expired")
                  return Response.json({ error: "invalid_grant" }, { status: 400 });
                return Response.json({
                  access_token: code === "empty" ? "" : "test-access",
                  token_type: "Bearer",
                });
              }
              default:
                throw new Error(`Unexpected request: ${url.pathname}`);
            }
          },
        });
      const where = { spaceId };
      const policy = () => prisma.spacePolicy.findUniqueOrThrow({ where });
      await runAsSystem("restrict the owner's Space", async () => {
        await prisma.spaceMember.create({
          data: {
            id: randomUUID(),
            organizationId,
            spaceId,
            userId,
            role: "owner",
            createdAt: new Date(),
          },
        });
        await prisma.spacePolicy.create({ data: { spaceId, restrictTools: true } });
      });
      try {
        const rpc = client(broker());
        const preset = mcpPresetForEndpoint(endpoint)!;
        const catalog = () => mcpPresetCatalogItems(prisma, actor, [preset], broker());
        for (const code of ["expired", "empty"]) {
          const attempt = await rpc.mcp.servers.connect({ name: "Design", endpoint });
          if (attempt.signIn.status !== "authorization_required")
            throw new Error("Expected sign-in");
          const { sessionId } = attempt.signIn;
          await expect(
            client(broker()).mcp.oauth.complete({ sessionId, state: sessionId, code }),
          ).rejects.toThrow();
          expect(await servers()).toMatchObject([{ secretId: null }]);
          expect((await policy()).allowedTools).toEqual([]);
        }
        const { server, signIn } = await rpc.mcp.servers.connect({ name: "Design", endpoint });
        if (signIn.status !== "authorization_required") throw new Error("Expected sign-in");
        expect((await policy()).allowedTools).toEqual([]);
        expect(await servers()).toMatchObject([{ secretId: null }]);
        expect(await rpc.mcp.servers.list()).toMatchObject([{ oauthStatus: "none" }]);

        const { sessionId } = signIn;
        await client(broker()).mcp.oauth.complete({
          sessionId,
          state: sessionId,
          code: "test-code",
        });
        expect(await rpc.mcp.servers.list()).toMatchObject([{ oauthStatus: "connected" }]);
        expect((await policy()).allowedTools).toEqual([spaceToolKey("mcp", server.id)]);
        expect(await assignments()).toEqual([]);
        expect(await catalog()).toMatchObject([{ connected: true }]);
        await rpc.mcp.oauth.disconnect({ serverId: server.id });
        expect(await catalog()).toMatchObject([{ connected: false }]);
      } finally {
        await runAsSystem("restore the Space", async () => {
          await prisma.spacePolicy.delete({ where });
          await prisma.spaceMember.deleteMany({ where: { spaceId, userId } });
        });
      }
    }),
  );

  it(
    "does not assign a direct sign-in preset to a bot if the endpoint offers no sign-in",
    asActor(async () => {
      vi.spyOn(mcpOAuth, "begin").mockResolvedValue({ status: "authorization_not_requested" });
      const rpc = client();
      await rpc.mcp.servers.connect({
        name: "Design",
        endpoint: "https://mcp.paper.design",
        botId,
      });
      expect(await assignments()).toEqual([]);
    }),
  );

  it(
    "adds one server when two sign-ins to the same new address start together",
    asActor(async () => {
      vi.spyOn(mcpOAuth, "begin").mockResolvedValue({ status: "authorization_not_requested" });
      const rpc = client();

      const [first, second] = await Promise.all([
        rpc.mcp.servers.connect({ name: "Tracker", endpoint: "https://mcp.tracker.example.test/" }),
        rpc.mcp.servers.connect({ name: "Tracker", endpoint: "https://mcp.tracker.example.test" }),
      ]);

      expect(second.server.id).toBe(first.server.id);
      expect(await servers()).toHaveLength(1);
    }),
  );

  it(
    "adds a new server rather than reuse a disabled one",
    asActor(async () => {
      vi.spyOn(mcpOAuth, "begin").mockResolvedValue({ status: "authorization_not_requested" });
      const rpc = client();
      const endpoint = "https://mcp.tracker.example.test/mcp";
      const { server } = await rpc.mcp.servers.connect({ name: "Tracker", endpoint });
      await prisma.mcpServer.update({ where: { id: server.id }, data: { enabled: false } });

      const again = await rpc.mcp.servers.connect({ name: "Tracker", endpoint });

      expect(again.server.id).not.toBe(server.id);
    }),
  );

  it(
    "never connects a bot to another account of a disabled server at that address",
    asActor(async () => {
      vi.spyOn(mcpOAuth, "begin").mockResolvedValue({ status: "authorization_not_requested" });
      const rpc = client();
      const endpoint = "https://mcp.tracker.example.test/mcp";
      const { server } = await rpc.mcp.servers.connect({ name: "Tracker", endpoint });
      const team = await rpc.mcp.servers.addAccount({ id: server.id, name: "Team" });
      await prisma.mcpServer.update({ where: { id: server.id }, data: { enabled: false } });

      const again = await rpc.mcp.servers.connect({ name: "Tracker", endpoint });

      expect(again.server.id).not.toBe(team.id);
    }),
  );

  it(
    "connects past a saved server whose address no longer parses",
    asActor(async () => {
      vi.spyOn(mcpOAuth, "begin").mockResolvedValue({ status: "authorization_not_requested" });
      const rpc = client();
      const { server } = await rpc.mcp.servers.connect({
        name: "Old",
        endpoint: "https://mcp.old.example.test/mcp",
      });
      await prisma.mcpServer.update({ where: { id: server.id }, data: { endpoint: "not a url" } });

      const next = await rpc.mcp.servers.connect({
        name: "Tracker",
        endpoint: "https://mcp.tracker.example.test/mcp",
      });

      expect(next.server.id).not.toBe(server.id);
    }),
  );

  it(
    "gives the bot a server that needs no sign-in right away",
    asActor(async () => {
      vi.spyOn(mcpOAuth, "begin").mockResolvedValue({ status: "authorization_not_requested" });

      const { server } = await client().mcp.servers.connect({
        name: "Open tools",
        endpoint: "https://mcp.open.example.test/mcp",
        botId,
      });

      expect(await assignments()).toMatchObject([{ serverId: server.id }]);
    }),
  );

  it(
    "gives the bot the server only once its sign-in finishes",
    asActor(async () => {
      const begin = vi.spyOn(mcpOAuth, "begin").mockResolvedValue({
        status: "authorization_required",
        sessionId: "session-1",
        authorizationUrl: "https://auth.tracker.example.test/authorize",
      });
      const rpc = client();

      const { server } = await rpc.mcp.servers.connect({
        name: "Tracker",
        endpoint: "https://mcp.tracker.example.test/mcp",
        botId,
      });
      expect(begin).toHaveBeenCalledWith(expect.objectContaining({ serverId: server.id, botId }));
      expect(await assignments()).toEqual([]);

      vi.spyOn(mcpOAuth, "complete").mockResolvedValue({ serverId: server.id, revision: 1, botId });
      await expect(
        rpc.mcp.oauth.complete({ sessionId: "session-1", state: "session-1", code: "fake-code" }),
      ).resolves.toEqual({ ok: true });

      expect(await assignments()).toMatchObject([{ serverId: server.id }]);
    }),
  );

  it(
    "still connects when the bot it was for is gone",
    asActor(async () => {
      vi.spyOn(mcpOAuth, "begin").mockResolvedValue({ status: "authorization_not_requested" });
      const { server } = await client().mcp.servers.connect({
        name: "Tracker",
        endpoint: "https://mcp.tracker.example.test/mcp",
      });
      vi.spyOn(mcpOAuth, "complete").mockResolvedValue({
        serverId: server.id,
        revision: 1,
        botId: "deleted-bot",
      });

      await expect(
        client().mcp.oauth.complete({ sessionId: "session-1", state: "session-1", code: "code" }),
      ).resolves.toEqual({ ok: true });
    }),
  );
});
