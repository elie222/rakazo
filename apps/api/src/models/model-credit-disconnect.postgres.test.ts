import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { assertInboundBotModel } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handle } from "../router-test-support.js";
import { handleRpcError } from "../rpc-errors.js";

const suite = process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;
suite("personal connection removal preserves credit models (PostgreSQL)", () => {
  const stamp = `${process.pid}-${Date.now()}`;
  const userId = `credit-disconnect-user-${stamp}`;
  const organizationId = `credit-disconnect-org-${stamp}`;
  const spaceIds = [`credit-disconnect-a-${stamp}`, `credit-disconnect-b-${stamp}`];
  const credentialId = `credit-disconnect-key-${stamp}`;
  const secretId = `credit-disconnect-secret-${stamp}`;
  const actor: Actor = {
    userId,
    spaceId: spaceIds[0]!,
    email: `credit-disconnect-${stamp}@rakazo.test`,
    isDeploymentOwner: false,
  };
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    system = asSystem(db.prisma);
    const createdAt = new Date();
    await system.user.create({
      data: { id: userId, name: "Disconnect fixture", email: actor.email, emailVerified: false },
    });
    await system.organization.create({
      data: { id: organizationId, name: "Disconnect fixture", slug: organizationId, createdAt },
    });
    await system.member.create({
      data: {
        id: `credit-disconnect-member-${stamp}`,
        organizationId,
        userId,
        role: "owner",
        createdAt,
      },
    });
    for (const spaceId of spaceIds) {
      await system.space.create({
        data: { id: spaceId, organizationId, name: "Fixture", createdByUserId: userId },
      });
      await system.spaceMember.create({
        data: { id: `${spaceId}-member`, spaceId, organizationId, userId, createdAt },
      });
    }
  });
  beforeEach(async () => {
    await system.userModelRoleChoice.deleteMany({ where: { userId } });
    await system.spaceModelRoleChoice.deleteMany({ where: { userId } });
    await system.userModelCredential.deleteMany({ where: { userId } });
    await system.secret.deleteMany({ where: { userId } });
    await system.secret.create({
      data: { id: secretId, userId, kind: "model", ciphertext: "fake-ciphertext" },
    });
    await system.userModelCredential.create({
      data: { id: credentialId, userId, provider: "openai", label: "Personal", secretId },
    });
    const choices = [
      {
        userId,
        role: "main",
        position: 0,
        provider: "openai",
        modelId: "example-model",
        creditOfferingId: "approved-fixture",
      },
      {
        userId,
        role: "main",
        position: 1,
        provider: "openai",
        modelId: "example-model",
        credentialId,
      },
      { userId, role: "main", position: 2, provider: "openai", modelId: "legacy-model" },
      { userId, role: "main", position: 3, provider: "anthropic", modelId: "other-model" },
    ];
    await system.userModelRoleChoice.createMany({ data: choices });
    await system.spaceModelRoleChoice.createMany({
      data: spaceIds.flatMap((spaceId) => choices.map((choice) => ({ ...choice, spaceId }))),
    });
  });
  afterAll(async () => {
    await system.organization.delete({ where: { id: organizationId } });
    await system.user.delete({ where: { id: userId } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });
  async function disconnect(kind: string, provider = "openai") {
    const deps = {
      prisma: db.prisma,
      secrets: { load: async (value: string) => value },
      oauthLogins: { cancelProvider: vi.fn(async () => undefined) },
      env: {
        defaultProvider: "scripted",
        defaultModel: "fake-model",
        webOrigin: "https://example.test",
        screenProxySecret: "fake-test-secret",
        sandboxProvider: "fake",
        agentRuntime: "scripted",
      },
    } as unknown as RouterDeps;
    let failure: unknown;
    const handler = new RPCHandler(createRouter(deps), {
      clientInterceptors: [
        onError((error, { path }) => {
          failure = error;
          handleRpcError(error, path);
        }),
      ],
    });
    const response = await handle(
      handler,
      new Request("https://api.example.test/rpc/models/disconnect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          json: { provider, ...(kind === "named" ? { credentialId } : {}) },
        }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    if (response.status >= 500) throw failure;
    return response;
  }

  it.skipIf(process.platform !== "linux")(
    "keeps the last connection for an active inbound pin in another Space",
    async () => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      try {
        const spaceId = spaceIds[1]!;
        const bot = await system.bot.create({
          data: { spaceId, userId, name: "Fixture", color: "blue" },
        });
        const routine = await system.routine.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            name: "Webhook",
            prompt: "fixture",
            crons: [],
            active: true,
            subscriptions: [{ kind: "webhook" }],
            modelProvider: "openai",
            modelId: "fixture-model",
          },
        });
        expect((await disconnect("named")).status).toBe(400);
        expect(await system.userModelCredential.count({ where: { id: credentialId } })).toBe(1);
        await system.routine.update({ where: { id: routine.id }, data: { active: false } });
        expect((await disconnect("named")).status).toBe(200);
        expect(await system.userModelCredential.count({ where: { id: credentialId } })).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "ignores only unreachable shared chat triggers when changing the bot model",
    async () => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      const spaceId = spaceIds[1]!;
      const creator = await system.user.create({
        data: {
          name: "Fixture",
          id: `creator-${stamp}`,
          email: `creator-${stamp}@example.test`,
          emailVerified: false,
        },
      });
      const bot = await system.bot.create({
        data: { spaceId, userId: creator.id, name: "Fixture", color: "blue" },
      });
      try {
        const routine = await system.routine.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            name: "Chat",
            prompt: "fixture",
            crons: [],
            active: true,
            subscriptions: [{ kind: "chat", provider: "chat" }],
          },
        });
        const change = () =>
          system.$transaction((tx) =>
            assertInboundBotModel(tx, { spaceId, botId: bot.id }, "antigravity-cli"),
          );
        await expect(change()).resolves.toBeUndefined();
        await system.bot.update({ where: { id: bot.id }, data: { conversationMode: "private" } });
        await expect(change()).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await system.bot.update({ where: { id: bot.id }, data: { conversationMode: "shared" } });
        await system.routine.update({
          where: { id: routine.id },
          data: { subscriptions: [{ kind: "chat", provider: "chat" }, { kind: "webhook" }] },
        });
        await expect(change()).rejects.toMatchObject({ code: "BAD_REQUEST" });
      } finally {
        vi.unstubAllEnvs();
        await system.routine.deleteMany({ where: { botId: bot.id } });
        await system.bot.delete({ where: { id: bot.id } });
        await system.user.delete({ where: { id: creator.id } });
      }
    },
  );

  it.skipIf(process.platform !== "linux").each(["routine", "bot"])(
    "keeps the only compatible connection serving a webhook model set on the %s",
    async (source) => {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      const provider = "openai-compatible";
      const endpoint = (...enabledModelIds: string[]) =>
        JSON.stringify({
          kind: "openai_compatible",
          baseUrl: "https://example.test",
          enabledModelIds,
        });
      const spaceId = spaceIds[1]!;
      const bot = await system.bot.create({
        data: { spaceId, userId, name: "Fixture", color: "blue" },
      });
      try {
        await system.userModelCredential.update({
          where: { id: credentialId },
          data: { provider },
        });
        await system.secret.update({
          where: { id: secretId },
          data: { ciphertext: endpoint("first") },
        });
        const other = await system.secret.create({
          data: { userId, kind: "model", ciphertext: endpoint("second") },
        });
        await system.userModelCredential.create({
          data: { userId, provider, label: "Other", secretId: other.id },
        });
        if (source === "bot")
          await system.bot.update({
            where: { id: bot.id },
            data: { modelProvider: provider, modelId: "first" },
          });
        for (const modelId of ["first", "second"]) {
          await system.routine.create({
            data: {
              spaceId,
              userId,
              botId: bot.id,
              name: modelId,
              prompt: "fixture",
              crons: [],
              active: true,
              subscriptions: [{ kind: "webhook" }],
              ...(source === "bot" && modelId === "first"
                ? {}
                : { modelProvider: provider, modelId }),
            },
          });
        }
        expect((await disconnect("named", provider)).status).toBe(400);
        expect(await system.userModelCredential.count({ where: { userId } })).toBe(2);
        await system.secret.update({
          where: { id: other.id },
          data: { ciphertext: endpoint("first", "second") },
        });
        expect((await disconnect("named", provider)).status).toBe(200);
        expect(await system.userModelCredential.count({ where: { userId } })).toBe(1);
      } finally {
        vi.unstubAllEnvs();
        await system.routine.deleteMany({ where: { botId: bot.id } });
      }
    },
  );

  it.each(["named", "provider-wide"])(
    "preserves account and every Space credit choice when removing the last key (%s)",
    async (kind) => {
      const response = await disconnect(kind);
      expect(response.status).toBe(200);
      const remaining = [
        {
          provider: "openai",
          modelId: "example-model",
          creditOfferingId: "approved-fixture",
          credentialId: null,
          position: 0,
        },
        {
          provider: "anthropic",
          modelId: "other-model",
          creditOfferingId: null,
          credentialId: null,
          position: 3,
        },
      ];
      const select = {
        provider: true,
        modelId: true,
        creditOfferingId: true,
        credentialId: true,
        position: true,
      } as const;
      expect(
        await system.userModelRoleChoice.findMany({
          where: { userId },
          orderBy: { position: "asc" },
          select,
        }),
      ).toEqual(remaining);
      for (const spaceId of spaceIds)
        expect(
          await system.spaceModelRoleChoice.findMany({
            where: { userId, spaceId },
            orderBy: { position: "asc" },
            select,
          }),
        ).toEqual(remaining);
      expect(await system.userModelCredential.count({ where: { userId } })).toBe(0);
      expect(await system.secret.count({ where: { id: secretId } })).toBe(0);
    },
  );
});
