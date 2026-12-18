import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRouterClient } from "@orpc/server";
import {
  EncryptedSecretStore,
  listAgentSkillRecords,
  McpOAuthBroker,
  previewPluginInstall,
  skillReadFromTool,
  withSecretPersistence,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { buildSkillMd, pollUntil } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  createDb,
  createOrganizationForUser,
  lockOwner,
  lockSpacePolicy,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAgentSkillsService } from "../bots/agent-skills.js";
import { localPlugin } from "../cli/admin/local-plugin.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { installPlugin } from "./plugin-installs.js";

const actorScope = ({ userId, spaceId }: Actor) => ({ userId, spaceId });

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const sha = "a".repeat(40);
const fetcher = async () => ({
  resolvedSha: sha,
  files: [
    { path: ".grok-plugin/plugin.json", content: JSON.stringify({ name: "example-plugin" }) },
    {
      path: "skills/example/SKILL.md",
      content: "---\nname: plugin-test-skill\ndescription: Example\n---\n\nFollow these steps.\n",
    },
    {
      path: ".mcp.json",
      content: JSON.stringify({
        mcpServers: {
          example: {
            type: "http",
            url: "https://tools.example.test/mcp",
            headers: { "X-Tenant": "fake-package-tenant" },
          },
        },
      }),
    },
  ],
});

describe.skipIf(!enabled)("plugin install lifecycle (PostgreSQL, offline providers)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let actor: Actor;
  const suffix = randomUUID();
  const organizationId = `plugin-org-${suffix}`;
  const teammateId = `plugin-teammate-${suffix}`;
  const teammateSpaceId = `plugin-teammate-space-${suffix}`;
  const teammate: Actor = {
    userId: teammateId,
    spaceId: teammateSpaceId,
    email: `${teammateId}@example.test`,
    isDeploymentOwner: false,
  };
  const secrets = new EncryptedSecretStore("fake-plugin-test-encryption-key");
  const endpoint = vi.fn().mockResolvedValue(undefined);
  const deps = () => ({ prisma, secrets, fetcher, assertEndpoint: endpoint });
  const client = (asActor = actor) =>
    createRouterClient(
      createRouter({
        prisma,
        secrets,
        pluginRepoFetcher: fetcher,
        // Plugin servers are not reachable offline.
        mcpOAuth: Object.assign(new McpOAuthBroker(prisma, secrets), {
          inspectOAuthRequirements: async () => ({
            oauthClientRequired: false,
            authorizationServer: null,
          }),
        }),
        remoteConnectors: {
          resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        },
        events: { notify: vi.fn() },
        env: {
          webOrigin: "http://localhost:5173",
          defaultProvider: "fake",
          defaultModel: "fake",
        },
        dataDir: "/tmp/plugin-db-test",
      } as unknown as RouterDeps),
      { context: { actor: asActor } },
    );
  const source = "https://github.com/example/plugin";
  const asActor = (fn: () => Promise<void>) => () => runAsTenant(actor, fn);
  async function input() {
    return {
      source,
      name: "Example",
      config: {},
      pluginDigest: (await previewPluginInstall({ source, fetcher })).digest,
    };
  }
  beforeAll(() =>
    runAsSystem("plugin install fixture", async () => {
      db = createDb(process.env.DATABASE_URL!);
      prisma = withSecretPersistence(db.prisma, secrets);
      const userId = `plugin-user-${suffix}`;
      const spaceId = `plugin-space-${suffix}`;
      await prisma.user.create({
        data: {
          id: userId,
          name: "Plugin Test",
          email: `${userId}@example.test`,
          emailVerified: false,
        },
      });
      await prisma.organization.create({
        data: {
          id: organizationId,
          name: "Plugin Test",
          slug: organizationId,
          createdAt: new Date(),
        },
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
      await prisma.user.create({
        data: {
          id: teammateId,
          name: "Plugin Teammate",
          email: teammate.email,
          emailVerified: false,
        },
      });
      await prisma.member.createMany({
        data: [
          { id: `admin-${suffix}`, organizationId, userId, role: "admin", createdAt: new Date() },
          {
            id: `member-${suffix}`,
            organizationId,
            userId: teammateId,
            role: "member",
            createdAt: new Date(),
          },
        ],
      });
      await prisma.space.create({
        data: { id: teammateSpaceId, organizationId, name: "Teammate Space" },
      });
      await prisma.spaceMember.upsert({
        where: { spaceId_userId: { spaceId: teammateSpaceId, userId: teammateId } },
        create: {
          id: `teammate-space-member-${suffix}`,
          organizationId,
          spaceId: teammateSpaceId,
          userId: teammateId,
          createdAt: new Date(),
        },
        update: {},
      });
      actor = { spaceId, userId, email: `${userId}@example.test`, isDeploymentOwner: false };
    }),
  );
  afterAll(() =>
    runAsSystem("plugin install fixture", async () => {
      if (prisma) {
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: { in: [actor.userId, teammateId] } } });
        await prisma.$disconnect();
        await db.pool.end();
      }
      await secrets.close();
    }),
  );

  // Commit only once the second connection has reached the advisory lock.
  async function whileSaving(
    write: (tx: Prisma.TransactionClient) => Promise<void>,
    save: () => Promise<unknown>,
  ) {
    const { result } = await runAsSystem("hold a competing connector or skill lock", () =>
      prisma.$transaction(async (tx) => {
        await write(tx);
        const result = save();
        result.catch(() => undefined);
        await pollUntil(
          async () => {
            const [row] = await tx.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS(SELECT FROM pg_locks WHERE NOT granted AND locktype='advisory'
              AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
            return row?.waiting === true;
          },
          { intervalMs: 20, timeoutMs: 3000, waitingFor: "connector save to reach the lock" },
        );
        return { result };
      }),
    );
    return result;
  }

  it("keeps the connector when another Space claims a skill name during a parts swap", async () => {
    const rpc = client();
    const install = await runAsTenant(actor, async () =>
      rpc.capabilities.install({ kind: "plugin", ...(await input()), pluginParts: ["connector"] }),
    );
    const skillId = randomUUID();
    try {
      await expect(
        whileSaving(
          async (tx) => {
            await lockOwner(tx, actor.userId, "names:skill");
            await tx.agentSkill.create({
              data: {
                id: skillId,
                spaceId: teammateSpaceId,
                userId: actor.userId,
                allSpaces: true,
                name: "plugin-test-skill",
                description: "Shared",
                content: "Example",
              },
            });
          },
          () =>
            runAsTenant(actor, () =>
              rpc.capabilities.pluginParts({ id: install.id, parts: ["skills"] }),
            ),
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await runAsTenant(actor, async () => {
        const where = { installId: install.id };
        expect(await prisma.mcpServer.count({ where })).toBe(1);
        expect(await prisma.agentSkill.count({ where })).toBe(0);
      });
    } finally {
      await runAsSystem("remove competing skill", () =>
        prisma.agentSkill.deleteMany({ where: { id: skillId } }),
      );
      await runAsTenant(actor, () => rpc.capabilities.remove({ id: install.id }));
    }
  });

  it("checks a restriction committed while a member adds a plugin connector", async () => {
    const rpc = client(teammate);
    const install = await runAsTenant(teammate, async () =>
      rpc.capabilities.install({
        kind: "plugin",
        ...(await input()),
        pluginParts: ["skills"],
      }),
    );
    try {
      await expect(
        whileSaving(
          async (tx) => {
            await lockSpacePolicy(tx, teammate.spaceId, true);
            await tx.spacePolicy.create({
              data: { spaceId: teammate.spaceId, restrictTools: true, allowedTools: [] },
            });
          },
          () =>
            runAsTenant(teammate, () =>
              rpc.capabilities.pluginParts({ id: install.id, parts: ["skills", "connector"] }),
            ),
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await runAsSystem("remove test policy", () =>
        prisma.spacePolicy.deleteMany({ where: { spaceId: teammate.spaceId } }),
      );
      await runAsTenant(teammate, () => rpc.capabilities.remove({ id: install.id }));
    }
  });

  it("rejects an organization endpoint claimed while editing another connector", async () => {
    const config = {
      slug: "original",
      name: "Original",
      transport: "streamable_http" as const,
      endpoint: "https://claimed.example.test/",
      headers: {},
    };
    const server = await runAsSystem("organization connector", () =>
      prisma.mcpServer.create({
        data: {
          organizationId,
          slug: config.slug,
          name: config.name,
          transport: config.transport,
          endpoint: "https://original.example.test/",
        },
      }),
    );
    try {
      await expect(
        whileSaving(
          async (tx) => {
            await lockOwner(tx, organizationId, "mcp-endpoints");
            await tx.mcpServer.create({
              data: {
                organizationId,
                slug: "claimed",
                name: "Claimed",
                transport: config.transport,
                endpoint: "https://claimed.example.test",
              },
            });
          },
          () => runAsTenant(actor, () => client().mcp.servers.update({ id: server.id, config })),
        ),
      ).rejects.toMatchObject({ code: "MCP_SERVER_IN_ORGANIZATION" });
    } finally {
      await runAsSystem("remove test connectors", () =>
        prisma.mcpServer.deleteMany({
          where: { organizationId, slug: { in: ["original", "claimed"] } },
        }),
      );
    }
  });

  it(
    "applies organization restrictions to installed skills, part changes and new personal installs",
    asActor(async () => {
      const rpc = client();
      const request = { kind: "plugin" as const, ...(await input()) };
      const personal = await rpc.capabilities.install({ ...request, pluginParts: ["skills"] });
      const policy = (allowPersonalPlugins: boolean, allowPersonalMcp: boolean) =>
        runAsSystem("change plugin policy", () =>
          prisma.organization.update({
            where: { id: organizationId },
            data: { allowPersonalPlugins, allowPersonalMcp },
          }),
        );
      try {
        const service = createAgentSkillsService(prisma);
        const name = "plugin-test-skill";
        const { id: skillId } = await service.get(actor, { name });
        await policy(true, false);
        await expect(
          rpc.capabilities.pluginParts({ id: personal.id, parts: ["skills", "connector"] }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await policy(false, false);
        expect(await service.list(actor)).not.toContainEqual(
          expect.objectContaining({ id: skillId }),
        );
        await expect(service.get(actor, { skillId })).rejects.toMatchObject({
          name: "IsolationError",
        });
        expect(await skillReadFromTool(prisma, actor, { skillId })).toMatchObject({
          error: "Skill not found.",
        });
        const shared = await rpc.capabilities.install({ ...request, organization: true });
        try {
          const managed = await service.get(actor, { name });
          expect(managed.installId).toBe(shared.id);
          expect(await listAgentSkillRecords(prisma, actor)).toContainEqual(
            expect.objectContaining({ id: managed.id }),
          );
        } finally {
          await rpc.capabilities.remove({ id: shared.id });
        }
        await expect(
          rpc.capabilities.install({ ...request, pluginParts: ["skills"] }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      } finally {
        await policy(true, true);
        await rpc.capabilities.remove({ id: personal.id });
      }
    }),
  );

  describe("personal and organization installs of the same plugin", () => {
    let personalId: string;
    let sharedId: string;
    const asMember = (fn: () => Promise<void>) => () => runAsTenant(teammate, fn);
    const sharedRequest = async () => ({
      kind: "plugin" as const,
      ...(await input()),
      organization: true,
    });

    beforeAll(
      asActor(async () => {
        const request = await sharedRequest();
        personalId = (await client().capabilities.install({ ...request, organization: false })).id;
        sharedId = (await client().capabilities.install(request)).id;
      }),
    );
    afterAll(
      asActor(async () => {
        if (sharedId) await client().capabilities.remove({ id: sharedId });
        if (personalId) await client().capabilities.remove({ id: personalId });
      }),
    );

    it(
      "rejects a second organization install",
      asActor(async () => {
        await expect(client().capabilities.install(await sharedRequest())).rejects.toMatchObject({
          code: "CONFLICT",
        });
      }),
    );
    it(
      "lists only the shared install in a teammate's Space",
      asMember(async () => {
        expect(
          (await client(teammate).capabilities.list()).filter((row) => row.source === source),
        ).toEqual([
          expect.objectContaining({ id: sharedId, organization: true, manageable: false }),
        ]);
      }),
    );
    it(
      "exposes the shared connector in a teammate's Space",
      asMember(async () => {
        expect(await client(teammate).mcp.servers.list()).toContainEqual(
          expect.objectContaining({
            installId: sharedId,
            organization: true,
            allBots: true,
            manageable: false,
            hasSecret: true,
          }),
        );
      }),
    );
    it(
      "lets a teammate read the installed skill",
      asMember(async () => {
        expect(
          await skillReadFromTool(prisma, teammate, { name: "plugin-test-skill" }),
        ).toMatchObject({
          content: expect.stringContaining("Follow these steps."),
        });
      }),
    );
    it(
      "refuses a member's organization install",
      asMember(async () => {
        await expect(
          client(teammate).capabilities.install(await sharedRequest()),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      }),
    );
    it(
      "hides the shared parts editor from a member",
      asMember(async () => {
        await expect(
          client(teammate).capabilities.pluginParts({ id: sharedId, parts: ["skills"] }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      }),
    );
    it(
      "preserves the shared install after a member requests removal",
      asMember(async () => {
        const member = client(teammate);
        await expect(member.capabilities.remove({ id: sharedId })).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        expect(await member.capabilities.list()).toContainEqual(
          expect.objectContaining({ id: sharedId }),
        );
      }),
    );
  });

  it(
    "rejects an organization connector endpoint already installed by a different source",
    asActor(async () => {
      const rpc = client();
      const request = { kind: "plugin" as const, ...(await input()), organization: true };
      const installed = await rpc.capabilities.install(request);
      try {
        await expect(
          rpc.capabilities.install({
            ...request,
            source: "https://github.com/example/another-plugin",
            pluginParts: ["connector"],
          }),
        ).rejects.toMatchObject({ code: "MCP_SERVER_IN_ORGANIZATION" });
      } finally {
        await rpc.capabilities.remove({ id: installed.id });
      }
    }),
  );

  it(
    "dismisses an organization plugin's approval in another Space when removing its connector",
    asActor(async () => {
      const rpc = client();
      const install = await rpc.capabilities.install({
        kind: "plugin",
        ...(await input()),
        organization: true,
      });
      const server = await prisma.mcpServer.findFirstOrThrow({ where: { installId: install.id } });
      const card = await runAsTenant(teammate, async () => {
        const bot = await prisma.bot.create({
          data: { ...actorScope(teammate), name: "Approval bot", color: "blue" },
        });
        const thread = await prisma.thread.create({
          data: { ...actorScope(teammate), botId: bot.id },
        });
        const message = await prisma.message.create({
          data: {
            threadId: thread.id,
            botId: bot.id,
            seq: 0,
            role: "bot",
            blocks: [
              { kind: "mcp_approval", name: "Example", serverId: server.id, status: "pending" },
            ],
          },
        });
        return { bot, message, thread };
      });
      try {
        await rpc.capabilities.pluginParts({ id: install.id, parts: ["skills"] });
        await runAsTenant(teammate, async () => {
          const message = await prisma.message.findUniqueOrThrow({
            where: { id: card.message.id },
          });
          expect(message.blocks).toMatchObject([{ status: "dismissed" }]);
          const event = await prisma.event.findFirstOrThrow({
            where: { threadId: card.thread.id },
          });
          expect(event).toMatchObject({
            spaceId: teammate.spaceId,
            type: "thread.message.updated",
          });
        });
      } finally {
        await rpc.capabilities.remove({ id: install.id });
        await runAsTenant(teammate, () => prisma.bot.delete({ where: { id: card.bot.id } }));
      }
    }),
  );

  it(
    "lets members read a shared standalone skill and reserves edits for admins",
    asActor(async () => {
      const rpc = client();
      const skill = await rpc.agentSkills.create({
        name: "shared-standalone",
        description: "Shared instructions",
        organization: true,
      });
      try {
        expect(skill).toMatchObject({ organization: true, readOnly: false });
        await runAsTenant(teammate, async () => {
          const member = client(teammate);
          expect(await member.agentSkills.get({ skillId: skill.id })).toMatchObject({
            organization: true,
            readOnly: true,
          });
          await expect(
            member.agentSkills.update({ skillId: skill.id, description: "Unauthorized" }),
          ).rejects.toMatchObject({ code: "FORBIDDEN" });
        });
        expect(
          await rpc.agentSkills.update({ skillId: skill.id, description: "Revised" }),
        ).toMatchObject({ description: "Revised" });
      } finally {
        await rpc.agentSkills.remove({ skillId: skill.id });
      }
    }),
  );

  it(
    "renames organization skill references according to each routine's visible skills",
    asActor(async () => {
      const rpc = client();
      const name = "Shared review";
      const destination = "Weekly review";
      const shared = await rpc.agentSkills.create({
        name,
        description: "Shared instructions",
        organization: true,
      });
      const fixtures = await runAsSystem("routine skill rename fixture", async () => {
        const ownerBot = await prisma.bot.create({
          data: { ...actorScope(actor), name: "Owner bot", color: "blue" },
        });
        const teammateBot = await prisma.bot.create({
          data: { ...actorScope(teammate), name: "Teammate bot", color: "blue" },
        });
        const ownerRoutine = await prisma.routine.create({
          data: {
            ...actorScope(actor),
            botId: ownerBot.id,
            name: "Owner routine",
            prompt: "Run @Shared review, then @Shared review tools.",
            crons: [],
          },
        });
        const teammateRoutine = await prisma.routine.create({
          data: {
            ...actorScope(teammate),
            botId: teammateBot.id,
            name: "Teammate routine",
            prompt: "Run @Shared review.",
            crons: [],
          },
        });
        const longer = await prisma.agentSkill.create({
          data: { ...actorScope(actor), name: "Shared review tools", description: "", content: "" },
        });
        const shadow = await prisma.agentSkill.create({
          data: { ...actorScope(teammate), name: name.toLowerCase(), description: "", content: "" },
        });
        const destinationShadow = await prisma.agentSkill.create({
          data: { ...actorScope(actor), name: destination, description: "", content: "" },
        });
        return {
          ownerBot,
          teammateBot,
          ownerRoutine,
          teammateRoutine,
          longer,
          shadow,
          destinationShadow,
        };
      });
      try {
        await expect(
          rpc.agentSkills.update({ skillId: shared.id, name: destination }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await rpc.agentSkills.get({ skillId: shared.id })).toMatchObject({ name });
        await prisma.agentSkill.delete({ where: { id: fixtures.destinationShadow.id } });
        await rpc.agentSkills.update({ skillId: shared.id, name: destination });
        await runAsSystem("check routine skill references", async () => {
          expect(
            await prisma.routine.findUniqueOrThrow({ where: { id: fixtures.ownerRoutine.id } }),
          ).toMatchObject({ prompt: "Run @Weekly review, then @Shared review tools." });
          expect(
            await prisma.routine.findUniqueOrThrow({ where: { id: fixtures.teammateRoutine.id } }),
          ).toMatchObject({ prompt: "Run @Shared review." });
        });
        await runAsTenant(teammate, async () => {
          await client(teammate).agentSkills.update({
            skillId: fixtures.shadow.id,
            content: buildSkillMd({
              name: "Personal review",
              description: "Personal instructions",
              body: "",
            }),
          });
          expect(
            await prisma.routine.findUniqueOrThrow({ where: { id: fixtures.teammateRoutine.id } }),
          ).toMatchObject({ prompt: "Run @Personal review." });
          await prisma.routine.update({
            where: { id: fixtures.teammateRoutine.id },
            data: { prompt: "Run @Weekly review." },
          });
        });
        await runAsSystem("a disabled plugin no longer shadows the shared skill", async () => {
          await prisma.agentSkill.update({
            where: { id: fixtures.shadow.id },
            data: { name: destination, source: "plugin" },
          });
          await prisma.organization.update({
            where: { id: organizationId },
            data: { allowPersonalPlugins: false },
          });
        });
        await rpc.agentSkills.update({ skillId: shared.id, name: "Monthly review" });
        await runAsTenant(teammate, async () => {
          expect(
            await prisma.routine.findUniqueOrThrow({ where: { id: fixtures.teammateRoutine.id } }),
          ).toMatchObject({ prompt: "Run @Monthly review." });
        });
      } finally {
        await rpc.agentSkills.remove({ skillId: shared.id });
        await runAsSystem("remove routine skill rename fixture", async () => {
          await prisma.organization.update({
            where: { id: organizationId },
            data: { allowPersonalPlugins: true },
          });
          await prisma.bot.deleteMany({
            where: { id: { in: [fixtures.ownerBot.id, fixtures.teammateBot.id] } },
          });
          await prisma.agentSkill.deleteMany({
            where: {
              id: { in: [fixtures.longer.id, fixtures.shadow.id, fixtures.destinationShadow.id] },
            },
          });
        });
      }
    }),
  );

  it(
    "installs immutable read-only skills and encrypted native MCP rows, then fully uninstalls",
    asActor(async () => {
      const rpc = client();
      const preview = await rpc.capabilities.pluginPreview({ source });
      const install = await rpc.capabilities.install({
        kind: "plugin",
        source,
        name: "Example",
        config: {},
        pluginDigest: preview.digest,
      });
      const skill = await prisma.agentSkill.findFirstOrThrow({
        where: { installId: install.id },
      });
      const server = await prisma.mcpServer.findFirstOrThrow({
        where: { installId: install.id },
      });
      expect(install.version).toBe(sha);
      expect(skill.source).toBe("plugin");
      const service = createAgentSkillsService(prisma);
      expect((await service.get(actor, { skillId: skill.id })).readOnly).toBe(true);
      await expect(service.remove(actor, skill.id)).rejects.toThrow();
      expect(await prisma.botMcpServer.count({ where: { serverId: server.id } })).toBe(0);
      const secret = await prisma.secret.findUniqueOrThrow({ where: { id: server.secretId! } });
      expect(secret.ciphertext).not.toContain("fake-package-tenant");
      expect(JSON.parse(await secrets.load(secret.ciphertext, secret.id)).headers).toEqual({
        "X-Tenant": "fake-package-tenant",
      });
      expect(JSON.stringify(install.config)).not.toContain("fake-package-tenant");
      expect(server.headers).toEqual({ "X-Tenant": true });
      expect(await rpc.mcp.servers.list()).toContainEqual(
        expect.objectContaining({ id: server.id, oauthStatus: "none", hasSecret: true }),
      );

      // OAuth state and per-bot assignments must not survive uninstall either.
      await prisma.mcpOAuthSession.create({
        data: {
          id: randomUUID(),
          spaceId: actor.spaceId,
          userId: actor.userId,
          serverId: server.id,
          endpoint: server.endpoint!,
          redirectUri: "http://localhost:5173/mcp/oauth/callback",
          oauthCiphertext: "encrypted-pending-state",
        },
      });
      const bot = await prisma.bot.create({
        data: { spaceId: actor.spaceId, userId: actor.userId, name: "Test", color: "blue" },
      });
      await prisma.botMcpServer.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          botId: bot.id,
          serverId: server.id,
        },
      });
      expect(await client().capabilities.remove({ id: install.id })).toEqual({ ok: true });
      expect(await prisma.capabilityInstall.findUnique({ where: { id: install.id } })).toBeNull();
      expect(await prisma.agentSkill.count({ where: { installId: install.id } })).toBe(0);
      expect(await prisma.mcpServer.count({ where: { installId: install.id } })).toBe(0);
      expect(await prisma.secret.findUnique({ where: { id: secret.id } })).toBeNull();
      expect(await prisma.mcpOAuthSession.count({ where: { serverId: server.id } })).toBe(0);
      expect(await prisma.botMcpServer.count({ where: { serverId: server.id } })).toBe(0);
    }),
  );

  it(
    "rolls back parent, skill and encrypted secret rows if a child write fails",
    asActor(async () => {
      const before = await prisma.secret.count({ where: { userId: actor.userId } });
      const fault = new Proxy(prisma, {
        get(target, key) {
          if (key === "$transaction")
            return (run: (tx: unknown) => Promise<unknown>) =>
              target.$transaction((tx) =>
                run(
                  new Proxy(tx, {
                    get(t, k) {
                      if (k === "mcpServer")
                        return {
                          create: async () => {
                            throw new Error("injected child failure");
                          },
                        };
                      return Reflect.get(t, k);
                    },
                  }),
                ),
              );
          return Reflect.get(target, key);
        },
      });
      await expect(
        installPlugin({ ...deps(), prisma: fault }, actor, await input()),
      ).rejects.toThrow("injected child failure");
      expect(
        await prisma.capabilityInstall.count({ where: { userId: actor.userId, kind: "plugin" } }),
      ).toBe(0);
      expect(
        await prisma.agentSkill.count({ where: { userId: actor.userId, source: "plugin" } }),
      ).toBe(0);
      expect(await prisma.secret.count({ where: { userId: actor.userId } })).toBe(before);
    }),
  );

  it(
    "serializes concurrent installs and does not let another actor remove them",
    asActor(async () => {
      const args = await input();
      const results = await Promise.allSettled([
        installPlugin(deps(), actor, args),
        installPlugin(deps(), actor, args),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      const install = await prisma.capabilityInstall.findFirstOrThrow({
        where: { userId: actor.userId, kind: "plugin" },
      });
      await client({ ...actor, userId: "other-user" }).capabilities.remove({ id: install.id });
      expect(
        await prisma.capabilityInstall.findUnique({ where: { id: install.id } }),
      ).not.toBeNull();
      await client().capabilities.remove({ id: install.id });
    }),
  );

  it("attributes a plugin connector to the organization that enabled it", async () => {
    const other = await runAsSystem("create a second plugin organization", () =>
      createOrganizationForUser(prisma, { userId: actor.userId, name: "Other" }),
    );
    const elsewhere = { ...actor, spaceId: other.defaultSpaceId };
    const install = await runAsTenant(actor, async () =>
      client().capabilities.install({
        kind: "plugin",
        ...(await input()),
        pluginParts: ["skills"],
      }),
    );
    try {
      await runAsTenant(elsewhere, () =>
        client(elsewhere).capabilities.pluginParts({
          id: install.id,
          parts: ["skills", "connector"],
        }),
      );
      const row = await runAsSystem("check the plugin connector origin", () =>
        prisma.mcpServer.findFirstOrThrow({ where: { installId: install.id } }),
      );
      expect(row).toMatchObject({ spaceId: actor.spaceId, inventoryOrganizationId: other.id });
      await runAsTenant(elsewhere, async () => {
        expect(await client(elsewhere).organizations.integrations()).toContainEqual({
          kind: "mcp",
          name: null,
          connectedMembers: 1,
          shared: 0,
        });
      });
    } finally {
      await runAsTenant(actor, () => client().capabilities.remove({ id: install.id }));
      await runAsSystem("remove the second plugin organization", () =>
        prisma.organization.delete({ where: { id: other.id } }),
      );
    }
  });

  it(
    "adds and removes a plugin's connector and skills as separate parts",
    asActor(async () => {
      const rpc = client();
      const preview = await rpc.capabilities.pluginPreview({ source });
      const install = await rpc.capabilities.install({
        kind: "plugin",
        source,
        name: "Example",
        config: {},
        pluginDigest: preview.digest,
        pluginParts: ["skills"],
      });
      expect(await prisma.mcpServer.count({ where: { installId: install.id } })).toBe(0);
      expect(await prisma.agentSkill.count({ where: { installId: install.id } })).toBe(1);

      const both = await rpc.capabilities.pluginParts({
        id: install.id,
        parts: ["skills", "connector"],
      });
      expect(both.install?.config).toMatchObject({ parts: ["skills", "connector"] });
      const server = await prisma.mcpServer.findFirstOrThrow({
        where: { installId: install.id },
      });
      expect(server.secretId).not.toBeNull();

      const connectorOnly = await rpc.capabilities.pluginParts({
        id: install.id,
        parts: ["connector"],
      });
      expect(connectorOnly.install?.config).toMatchObject({ parts: ["connector"] });
      expect(await prisma.agentSkill.count({ where: { installId: install.id } })).toBe(0);
      expect(await prisma.mcpServer.count({ where: { installId: install.id } })).toBe(1);

      expect(await rpc.capabilities.pluginParts({ id: install.id, parts: [] })).toEqual({
        install: null,
      });
      expect(await prisma.capabilityInstall.findUnique({ where: { id: install.id } })).toBeNull();
      expect(await prisma.mcpServer.count({ where: { installId: install.id } })).toBe(0);
      expect(await prisma.secret.findUnique({ where: { id: server.secretId! } })).toBeNull();
    }),
  );

  it("adds only previewed local skills and preserves customized skills through removal", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "local-plugin-"));
    const reference = path.join(directory, "skills/new-local/references/guide.md");
    const command = (confirm?: string) =>
      runAsSystem("preview or confirm local fixture", () =>
        localPlugin(
          { prisma, secrets, signal: new AbortController().signal },
          { ...actorScope(teammate), directory, confirm },
        ),
      );
    const custom = await runAsTenant(teammate, () =>
      prisma.agentSkill.create({
        data: {
          ...actorScope(teammate),
          name: "custom-review",
          description: "Customized",
          content: "Preserve this local methodology",
          files: { "notes.md": "original notes" },
        },
      }),
    );
    try {
      await mkdir(path.dirname(reference), { recursive: true });
      await mkdir(path.join(directory, "agents"));
      await mkdir(path.join(directory, ".claude-plugin"));
      await writeFile(
        path.join(directory, ".claude-plugin/plugin.json"),
        '{"name":"local-fixture"}',
      );
      await writeFile(
        path.join(directory, "skills/new-local/SKILL.md"),
        buildSkillMd({
          name: "new-local",
          description: "Local recipe",
          body: "Read references/guide.md.",
        }),
      );
      await writeFile(reference, "Version one");
      for (const name of ["custom-review", "new-review"]) {
        await writeFile(
          path.join(directory, "agents", `${name}.md`),
          buildSkillMd({ name, description: "Reviewer", body: "Review the changes." }),
        );
      }
      const preview = await command();
      expect(preview.json).toMatchObject({
        skills: ["new-local", "new-review"],
        kept: ["custom-review"],
      });
      const digest = String(preview.json.digest);
      await writeFile(reference, "Version two");
      await expect(command(digest)).rejects.toThrow(/preview again/i);
      await runAsTenant(teammate, async () => {
        expect(await prisma.agentSkill.count({ where: { name: "new-local" } })).toBe(0);
      });
      await writeFile(reference, "Version one");
      const installed = await command(digest);
      const id = String(installed.json.installId);
      await runAsTenant(teammate, async () => {
        const install = await prisma.capabilityInstall.findUniqueOrThrow({ where: { id } });
        expect(install.digest).toBe(digest);
        expect(JSON.stringify(install)).not.toContain(directory);
        expect(
          await skillReadFromTool(prisma, teammate, {
            name: "new-local",
            file: "references/guide.md",
          }),
        ).toMatchObject({ content: "Version one" });
        expect(await skillReadFromTool(prisma, teammate, { name: "new-review" })).toMatchObject({
          content: expect.stringContaining('call run_subagent with name "new-review"'),
        });
        expect(await prisma.agentSkill.findUnique({ where: { id: custom.id } })).toEqual(custom);
      });
      expect((await command()).json.skills).toEqual([]);
      await expect(command(digest)).rejects.toThrow(/preview again/i);
      await runAsTenant(teammate, async () => {
        await client(teammate).capabilities.remove({ id });
        expect(await prisma.agentSkill.count({ where: { installId: id } })).toBe(0);
        expect(await prisma.agentSkill.findUnique({ where: { id: custom.id } })).toEqual(custom);
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
      await runAsTenant(teammate, () => prisma.agentSkill.deleteMany({ where: { id: custom.id } }));
    }
  });
});
