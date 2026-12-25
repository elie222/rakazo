import { randomUUID } from "node:crypto";
import { RPCHandler } from "@orpc/server/fetch";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  commitBotUpdate,
  createDb,
  createOrganizationForUser,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { validateBotModelUpdate } from "../bots/bot-model-update.js";
import { assertNoDanglingModelPins } from "../bots/model-pins.js";
import { queueMcpConnectedRun } from "../integrations/mcp-approval.js";
import { refreshCliModels } from "../models/refresh-cli-models.js";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { assertThreadImageInput } from "../threads/thread-image-admission.js";
import type { WebhookDeps } from "../webhooks/webhook.js";
import { mountWebhookHttpRoutes, WEBHOOK_SECRET_KIND } from "../webhooks/webhook.js";

const describePostgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

const image: MessageBlock[] = [
  { kind: "image", artifactId: "image-1", name: "picture.png", mimeType: "image/png" },
];
const TEXT_ONLY = { modelProvider: "openrouter", modelId: "deepseek/deepseek-v4-pro" };
const CUSTOM_MODEL = "custom-vision-model";
const WEBHOOK_TOKEN = "caller-scoping-webhook-token";

describePostgres("caller and tenant scoping (PostgreSQL)", () => {
  // The runtime login enforces row-level security; the owner login bypasses it, as an
  // install that still connects the app as the table owner does.
  let runtime: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createDb>;
  let system: PrismaClient;
  const id = (label: string) => `${label}-${randomUUID()}`;
  const organizationId = id("org");
  const shared = id("space-shared");
  const other = id("space-other");
  const userA = id("user-a");
  const userB = id("user-b");
  const actorA: Actor = {
    userId: userA,
    spaceId: shared,
    email: `${userA}@rakazo.test`,
    isDeploymentOwner: false,
  };

  beforeAll(async () => {
    runtime = createDb(process.env.DATABASE_URL!);
    const ownerUrl = process.env.DATABASE_MIGRATION_URL;
    if (!ownerUrl || ownerUrl === process.env.DATABASE_URL)
      throw new Error("DATABASE_MIGRATION_URL must name the table owner login");
    owner = createDb(ownerUrl);
    system = asSystem(runtime.prisma);
    for (const user of [userA, userB])
      await system.user.create({
        data: { id: user, name: user, email: `${user}@rakazo.test`, emailVerified: true },
      });
    await system.organization.create({
      data: { id: organizationId, name: "Scoping", slug: organizationId, createdAt: new Date() },
    });
    for (const space of [shared, other])
      await system.space.create({ data: { id: space, organizationId, name: space } });
    await system.member.createMany({
      data: [userA, userB].map((userId) => ({
        id: randomUUID(),
        organizationId,
        userId,
        role: "member",
        createdAt: new Date(),
      })),
    });
  });

  afterAll(async () => {
    await system.organization.deleteMany({
      where: { OR: [{ id: organizationId }, { members: { some: { userId: userA } } }] },
    });
    await system.user.deleteMany({ where: { id: { in: [userA, userB] } } });
    for (const db of [runtime, owner]) {
      await db?.prisma.$disconnect();
      await db?.pool.end();
    }
  });

  const bot = (spaceId: string, userId: string, data: Record<string, unknown> = {}) =>
    system.bot.create({
      data: {
        spaceId,
        userId,
        name: "Scoped",
        color: "ink",
        thread: { create: { spaceId, userId } },
        ...data,
      },
    });
  const secret = (userId: string, spaceId: string | null) =>
    system.secret.create({
      data: { userId, spaceId, kind: spaceId ? "mcp" : "model", ciphertext: randomUUID() },
    });

  it.skipIf(process.platform !== "linux")(
    "rejects a bot pin validated before a CLI catalog replacement",
    async () => {
      const { defaultSpaceId: spaceId } = await createOrganizationForUser(system, {
        userId: userA,
        name: "Pins",
      });
      const actor = { ...actorA, spaceId };
      const provider = "antigravity-cli";
      const original = await secret(userA, null);
      const replacement = await secret(userA, null);
      const login = await system.userModelCredential.create({
        data: { userId: userA, provider, label: "Fixture", secretId: original.id },
      });
      const existing = await bot(spaceId, userA);
      const prisma = runtime.prisma;
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture/profiles");
      try {
        await runAsTenant(actor, async () => {
          const validated = await validateBotModelUpdate(
            prisma,
            {
              prisma,
              secretStore: {
                load: async (ciphertext) =>
                  JSON.stringify({
                    kind: "cli",
                    profileId: "fixture",
                    enabledModelIds: [ciphertext === original.ciphertext ? "old" : "new"],
                  }),
              },
              refreshExpiredCredential: vi.fn(),
              defaultModel: vi.fn(),
            },
            actor,
            existing,
            { modelProvider: provider, modelId: "old", modelCredentialId: login.id },
          );
          await system.userModelCredential.update({
            where: { id: login.id },
            data: { secretId: replacement.id },
          });
          const save = () =>
            commitBotUpdate({
              prisma,
              actor,
              spaceId,
              botId: existing.id,
              threadId: randomUUID(),
              emitBotUpdated: false,
              notify: async () => undefined,
              data: validated.modelPatch!,
              validatedCli: validated.validatedCli,
            });
          await expect(save()).rejects.toMatchObject({ code: "CONFLICT" });
          expect(
            (await system.bot.findUniqueOrThrow({ where: { id: existing.id } })).modelCredentialId,
          ).toBeNull();
          const restored = await system.userModelCredential.update({
            where: { id: login.id },
            data: { secretId: original.id },
          });
          await system.secret.update({
            where: { id: original.id },
            data: { ciphertext: replacement.ciphertext },
          });
          await expect(save()).rejects.toMatchObject({ code: "CONFLICT" });
          await system.secret.update({
            where: { id: original.id },
            data: { ciphertext: original.ciphertext },
          });
          await save();
          expect(
            (await system.userModelCredential.findUniqueOrThrow({ where: { id: login.id } }))
              .updatedAt,
          ).toEqual(restored.updatedAt);
        });
        expect(
          (await system.bot.findUniqueOrThrow({ where: { id: existing.id } })).modelCredentialId,
        ).toBe(login.id);
      } finally {
        vi.unstubAllEnvs();
        await system.userModelCredential.delete({ where: { id: login.id } });
        await system.organization.delete({ where: { id: spaceId } });
      }
    },
  );

  it("holds the Space policy stable while checking inbound routines on pin removal", async () => {
    const { defaultSpaceId: spaceId } = await createOrganizationForUser(system, {
      userId: userA,
      name: "Triggers",
    });
    const existing = await bot(spaceId, userA, TEXT_ONLY);
    let canUnlock: boolean | undefined;
    await commitBotUpdate({
      prisma: system,
      spaceId,
      botId: existing.id,
      threadId: randomUUID(),
      emitBotUpdated: false,
      notify: async () => undefined,
      data: { modelProvider: null, modelId: null, modelCredentialId: null },
      checkInboundModel: async () => {
        const result = await owner.pool.query(
          "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
          [`space-policy:${spaceId}`],
        );
        canUnlock = result.rows[0].acquired;
      },
    });
    await system.organization.delete({ where: { id: spaceId } });
    expect(canUnlock).toBe(false);
  });

  it("reports visible bots and the member's routines inheriting a lost main model across Spaces", async () => {
    const { defaultSpaceId: spaceId } = await createOrganizationForUser(system, {
      userId: userA,
      name: "Plans",
    });
    const { defaultSpaceId } = await createOrganizationForUser(system, {
      userId: userA,
      name: "Refresh origin",
    });
    const actor = { ...actorA, spaceId: defaultSpaceId };
    const member = { spaceId, userId: userA };
    const provider = "fixture-cli";
    const { id: credentialId } = await system.userModelCredential.create({
      data: { userId: userA, provider, label: "Fixture", secretId: (await secret(userA, null)).id },
    });
    const primary = {
      userId: userA,
      role: "main",
      position: 0,
      provider,
      credentialId,
      modelId: "old",
    };
    await system.userModelRoleChoice.create({ data: primary });
    await system.spaceMember.update({
      where: { spaceId_userId: member },
      data: { role: "member" },
    });
    const sharedBot = await bot(spaceId, userB, { name: "Shared" });
    await bot(spaceId, userB, { name: "Restricted", access: "selected" });
    await bot(spaceId, userA, { name: "Archived", archivedAt: new Date() });
    await bot(spaceId, userA, {
      name: "Pinned",
      modelProvider: provider,
      modelId: "kept",
      modelCredentialId: credentialId,
    });
    const routine = { ...member, botId: sharedBot.id, prompt: "fixture", crons: [] };
    await system.routine.createMany({
      data: [
        { ...routine, name: "Daily" },
        { ...routine, name: "Other member", userId: userB },
        { ...routine, name: "Independent", ...TEXT_ONLY },
      ],
    });
    const deps = {
      prisma: runtime.prisma,
      secrets: {
        put: async (ciphertext: string) => ({ ciphertext }),
        load: async () =>
          JSON.stringify({ kind: "cli", profileId: "fixture", enabledModelIds: ["old", "kept"] }),
      },
    } as unknown as RouterDeps;
    const refresh = () =>
      runAsTenant(
        actor,
        async () =>
          (
            await refreshCliModels(
              deps,
              actor,
              { provider, credentialId },
              undefined,
              async () => ({ models: [{ id: "kept", label: "Kept", thinkingLevels: [] }] }),
            )
          ).affectedNames,
      );
    const account = "Account · main model";
    expect.soft(await refresh()).toEqual([account, "Daily", "Shared"]);
    await system.spacePolicy.create({ data: { spaceId, ...TEXT_ONLY } });
    expect.soft(await refresh()).toEqual([account]);
    await system.spacePolicy.delete({ where: { spaceId } });
    await system.spaceSettingOverride.create({ data: { ...member, setting: "models" } });
    expect.soft(await refresh()).toEqual([account]);
    await system.spaceModelRoleChoice.create({ data: { ...primary, spaceId } });
    const local = "Plans · main model";
    expect.soft(await refresh()).toEqual([account, "Daily", local, "Shared"]);
    await system.spaceMember.update({
      where: { spaceId_userId: member },
      data: {
        organizationModelConnectionId: "team",
        organizationModelProvider: "other",
        organizationModelId: "kept",
      },
    });
    expect.soft(await refresh()).toEqual([account, local]);
    await system.organization.delete({ where: { id: defaultSpaceId } });
    await system.userModelCredential.delete({ where: { id: credentialId } });
    await system.organization.delete({ where: { id: spaceId } });
  });

  it("checks unbound and teammate-preferred bots against the member's remaining CLI profiles", async () => {
    const { defaultSpaceId } = await createOrganizationForUser(system, {
      userId: userA,
      name: "Models",
    });
    const actor = { ...actorA, spaceId: defaultSpaceId };
    const provider = "antigravity-cli";
    const login = async (userId = userA) =>
      system.userModelCredential.create({
        data: {
          userId,
          provider,
          label: "Fixture",
          secretId: (await secret(userId, null)).id,
        },
      });
    const current = await login();
    const deps = {
      prisma: runtime.prisma,
      secrets: {
        put: async (ciphertext: string) => ({ ciphertext }),
        load: async () =>
          JSON.stringify({ kind: "cli", profileId: "fixture", enabledModelIds: ["old"] }),
      },
    } as unknown as RouterDeps;
    const reconnect = () =>
      runAsTenant(actor, () =>
        assertNoDanglingModelPins(
          deps,
          actor,
          current,
          { kind: "cli", profileId: "replacement", enabledModelIds: ["new"] },
          "new",
        ),
      );
    const pin = { modelProvider: provider, modelId: "old" };
    await bot(other, userB, pin);
    const teammate = await bot(defaultSpaceId, userB, { ...pin, archivedAt: new Date() });
    await expect(reconnect()).resolves.toBeUndefined();
    await system.bot.update({
      where: { id: teammate.id },
      data: { archivedAt: null, access: "selected" },
    });
    // Space owners can see a restricted bot. Other members need the bot shared with them.
    await expect(reconnect()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await system.spaceMember.update({
      where: { spaceId_userId: { spaceId: defaultSpaceId, userId: userA } },
      data: { role: "member" },
    });
    const refresh = () =>
      runAsTenant(actor, () =>
        refreshCliModels(
          deps,
          actor,
          { provider, credentialId: current.id },
          undefined,
          async () => ({ models: [{ id: "new", label: "New" }] }),
        ),
      );
    expect.soft((await refresh()).affectedNames).toEqual([]);
    await expect.soft(reconnect()).resolves.toBeUndefined();
    await system.botMember.create({
      data: { spaceId: defaultSpaceId, userId: userA, botId: teammate.id },
    });
    expect((await refresh()).affectedNames).toEqual([teammate.name]);
    await expect(reconnect()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // A teammate's preferred login cannot run this member's turn either.
    const teammateLogin = await login(userB);
    const setPin = (modelCredentialId: string | null) =>
      system.bot.update({ where: { id: teammate.id }, data: { modelCredentialId } });
    await setPin(teammateLogin.id);
    await expect(reconnect()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // The Space overrides both an unbound model and a teammate's preferred login.
    const where = { spaceId: defaultSpaceId };
    await system.spacePolicy.upsert({
      where,
      create: { ...where, ...TEXT_ONLY },
      update: TEXT_ONLY,
    });
    await expect(reconnect()).resolves.toBeUndefined();
    await setPin(null);
    await expect(reconnect()).resolves.toBeUndefined();
    await setPin(current.id);
    await expect(reconnect()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await setPin(teammateLogin.id);
    await system.spacePolicy.delete({ where });
    await expect(reconnect()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await login();
    await expect(reconnect()).resolves.toBeUndefined();
    await setPin(null);
    await expect(reconnect()).resolves.toBeUndefined();
    // A named connection cannot be replaced by the other login, even after archiving.
    for (const archivedAt of [null, new Date()]) {
      await system.bot.update({
        where: { id: teammate.id },
        data: { modelCredentialId: current.id, archivedAt },
      });
      await expect(reconnect()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  describe.each([
    ["the runtime login", () => runtime.prisma],
    ["the owner login, without row-level security", () => owner.prisma],
  ])("image admission through %s", (_role, prismaFor) => {
    const admit = (botId: string, configuration: Parameters<typeof assertThreadImageInput>[5]) =>
      runAsTenant(actorA, () =>
        assertThreadImageInput(prismaFor(), actorA, botId, image, undefined, configuration),
      );
    const hosted = () => ({
      secrets: { load: vi.fn(async () => "unused") },
      deployment: null,
      hostedProvider: TEXT_ONLY.modelProvider,
    });

    it("reads the space's bots, whoever created them, and none elsewhere", async () => {
      const own = await bot(shared, userA, TEXT_ONLY);
      const neighbors = await bot(shared, userB, TEXT_ONLY);
      const elsewhere = await bot(other, userA, TEXT_ONLY);

      await expect(admit(own.id, hosted())).rejects.toMatchObject({ code: "CONFLICT" });
      // Everyone in a space shares its bots, and a run uses the bot's own model.
      await expect(admit(neighbors.id, hosted())).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(admit(elsewhere.id, hosted())).resolves.toBeUndefined();
    });

    it.each([
      ["openai-compatible", CUSTOM_MODEL],
      ["openai-codex", "gpt-5.5"],
    ])("decrypts only the caller's account secret for %s", async (provider, modelId) => {
      const target = await bot(shared, userA, { modelProvider: provider, modelId });
      const credential = await system.userModelCredential.create({
        data: {
          userId: userA,
          provider,
          label: "Scoped",
          secretId: (await secret(userA, null)).id,
        },
      });
      const configured = () => {
        const load = vi.fn(async (_ciphertext: string, _ref?: string) =>
          JSON.stringify({
            kind: "openai_compatible",
            baseUrl: "http://127.0.0.1:9/v1",
            visionModelIds: [CUSTOM_MODEL],
          }),
        );
        return {
          load,
          configuration: {
            secrets: { load } as Pick<SecretStore, "load">,
            deployment: null,
            codexCatalog: { read: vi.fn(async () => undefined) },
          },
        };
      };
      const decryptedWith = async (secretId: string) => {
        await system.userModelCredential.update({
          where: { id: credential.id },
          data: { secretId },
        });
        const { load, configuration } = configured();
        const outcome = await admit(target.id, configuration).then(
          () => "admitted",
          () => "refused",
        );
        return { outcome, refs: load.mock.calls.map((call) => call[1]) };
      };

      const ownSecret = credential.secretId;
      const own = await decryptedWith(ownSecret);
      expect(own.refs).toContain(ownSecret);
      if (provider === "openai-compatible") expect(own.outcome).toBe("admitted");

      for (const foreign of [
        await secret(userB, null),
        await secret(userB, shared),
        await secret(userA, shared),
      ]) {
        const read = await decryptedWith(foreign.id);
        expect(read.refs).not.toContain(foreign.id);
        if (provider === "openai-compatible") expect(read.outcome).toBe("refused");
      }
    });
  });

  it("starts only the target bot's webhook routines in its own space", async () => {
    const target = await bot(shared, userA);
    const webhookSecret = await system.secret.create({
      data: { userId: userA, spaceId: shared, kind: WEBHOOK_SECRET_KIND, ciphertext: "sealed" },
    });
    await system.bot.update({
      where: { id: target.id },
      data: { webhookSecretId: webhookSecret.id },
    });
    const neighbor = await bot(shared, userB);
    const routine = (botId: string, spaceId: string, userId: string, prompt: string) =>
      system.routine.create({
        data: {
          botId,
          spaceId,
          userId,
          name: prompt,
          prompt,
          crons: [],
          active: true,
          webhookEnabled: true,
        },
      });
    await routine(target.id, shared, userA, "routine-of-target");
    await routine(neighbor.id, shared, userB, "routine-of-neighbor");
    await routine(target.id, other, userA, "routine-in-other-space");

    const sendUserMessage = vi.fn(async () => ({ messageId: "message", runId: null, seq: 1 }));
    const app = new Hono();
    app.use("/api/v1/bots/*", (_c, next) => runAsSystem("bot webhook", next));
    mountWebhookHttpRoutes(app, {
      prisma: runtime.prisma,
      secrets: { load: async () => WEBHOOK_TOKEN } as unknown as SecretStore,
      events: { sendUserMessage } as unknown as WebhookDeps["events"],
      jobs: { enqueue: vi.fn() },
    });

    const response = await app.request(`/api/v1/bots/${target.id}/webhook`, {
      method: "POST",
      headers: { authorization: `Bearer ${WEBHOOK_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ event: "ping" }),
    });

    expect(response.status).toBe(200);
    const sent = sendUserMessage.mock.calls[0] as unknown as [{ prompt: string }];
    expect(sent[0].prompt).toContain("routine-of-target");
    expect(sent[0].prompt).not.toContain("routine-of-neighbor");
    expect(sent[0].prompt).not.toContain("routine-in-other-space");
  });

  it("does not continue an MCP approval in an archived group chat", async () => {
    const member = await bot(shared, userA);
    const server = await system.mcpServer.create({
      data: {
        spaceId: shared,
        userId: userA,
        slug: id("mcp"),
        name: "Scoped MCP",
        transport: "http",
        endpoint: "http://127.0.0.1:9/mcp",
      },
    });
    const groupThread = async (archivedAt: Date | null) => {
      const group = await system.chatGroup.create({
        data: {
          spaceId: shared,
          userId: userA,
          name: "Group",
          archivedAt,
          members: { create: { botId: member.id } },
        },
      });
      return system.thread.create({ data: { spaceId: shared, userId: userA, groupId: group.id } });
    };
    const queue = (threadId: string) =>
      runAsTenant(actorA, () =>
        runtime.prisma.$transaction((tx) =>
          queueMcpConnectedRun(tx, actorA, { botId: member.id, serverId: server.id, threadId }),
        ),
      );

    const archived = await groupThread(new Date());
    const active = await groupThread(null);

    await expect(queue(archived.id)).resolves.toBeNull();
    await expect(queue(active.id)).resolves.toEqual(expect.any(String));
  });

  it("runs authenticated procedures inside the caller's tenant", async () => {
    const own = await bot(shared, userA, { name: "Own" });
    const elsewhere = await bot(other, userA, { name: "Elsewhere" });
    await system.user.update({ where: { id: userA }, data: { labs: ["board"] } });
    const router = createRouter({ prisma: runtime.prisma, env: {} } as unknown as RouterDeps);
    const call = async (procedure: string) => {
      const { response } = await new RPCHandler(router).handle(
        new Request(`https://api.example.test/rpc/${procedure}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: {} }),
        }),
        { prefix: "/rpc", context: { actor: actorA } },
      );
      expect(response?.status).toBe(200);
      return ((await response!.json()) as { json: Array<{ id: string; spaceId?: string }> }).json;
    };

    const listed = (await call("bots/list")).map((row) => row.id);
    expect(listed).toContain(own.id);
    expect(listed).not.toContain(elsewhere.id);
    expect(await call("boards/list")).toEqual([expect.objectContaining({ spaceId: shared })]);
  });

  it("scopes a person with two organizations to the one their Space is in", async () => {
    const work = await createOrganizationForUser(system, { userId: userA, name: "Work" });
    const inWork: Actor = { ...actorA, spaceId: work.defaultSpaceId };
    const workBot = await bot(work.defaultSpaceId, userA, { name: "Work" });
    const sharedBot = await bot(shared, userA, { name: "Shared" });
    const router = createRouter({ prisma: runtime.prisma, env: {} } as unknown as RouterDeps);
    const listed = async (actor: Actor) => {
      const { response } = await new RPCHandler(router).handle(
        new Request("https://api.example.test/rpc/bots/list", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: {} }),
        }),
        { prefix: "/rpc", context: { actor } },
      );
      return ((await response!.json()) as { json: Array<{ id: string }> }).json.map(
        (row) => row.id,
      );
    };

    expect(await listed(inWork)).toEqual([workBot.id]);
    expect(await listed(actorA)).toContain(sharedBot.id);
    expect(await listed(actorA)).not.toContain(workBot.id);
  });
});
