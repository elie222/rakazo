import { randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, bootstrapUserSpace, createDb, createThreadEvents } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("private assistant chat bindings (PostgreSQL)", () => {
  const users: string[] = [];
  let ownerDb: ReturnType<typeof createDb>;
  let appDb: ReturnType<typeof createDb>;
  let system: PrismaClient;

  beforeAll(() => {
    ownerDb = createDb(migrationUrl!);
    appDb = createDb(runtimeUrl!);
    system = asSystem(ownerDb.prisma);
  });

  afterAll(async () => {
    if (!ownerDb || !appDb) return;
    await system.organization.deleteMany({
      where: { members: { some: { userId: { in: users } } } },
    });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await Promise.all([ownerDb.prisma.$disconnect(), appDb.prisma.$disconnect()]);
    await Promise.all([ownerDb.pool.end(), appDb.pool.end()]);
  });

  function client(actor: Actor, localAssistantChat = true) {
    return createRouterClient(
      createRouter({
        prisma: appDb.prisma,
        env: { localAssistantChat },
        events: createThreadEvents(appDb.prisma),
      } as RouterDeps),
      { context: { actor } },
    );
  }

  async function fixture(conversationMode: "private" | "shared" = "private") {
    const userId = randomUUID();
    const email = `${userId}@rakazo.test`;
    users.push(userId);
    await system.user.create({ data: { id: userId, name: "Owner", email } });
    const { spaceId } = await bootstrapUserSpace(system, { id: userId });
    const actor = { userId, spaceId, email, isDeploymentOwner: false };
    const bot = await system.bot.create({
      data: { spaceId, userId, name: "Assistant", color: "blue", conversationMode },
    });
    await system.thread.create({ data: { botId: bot.id, spaceId, userId } });
    const api = client(actor);
    const connect = (server: { id: string; revision: number }) =>
      api.bots.update({
        botId: bot.id,
        externalChatId: server.id,
        externalChatRevision: server.revision,
      });
    return { actor, bot, api, connect };
  }

  async function connection(
    bot: { id: string; userId: string; spaceId: string },
    {
      assign = true,
      mode = "direct",
    }: { assign?: boolean; mode?: "direct" | "ask" | "ordinary" } = {},
  ) {
    const { userId, spaceId } = bot;
    const secret = await system.secret.create({
      data: { spaceId, userId, kind: "mcp", ciphertext: "fixture" },
    });
    const server = await system.mcpServer.create({
      data: {
        spaceId,
        userId,
        secretId: secret.id,
        name: "Assistant",
        slug: randomUUID(),
        transport: "streamable_http",
        endpoint:
          mode === "ordinary"
            ? "https://example.test/mcp"
            : `http://127.0.0.1:3001/rakazo/assistant/${mode}`,
      },
    });
    if (assign) {
      await system.botMcpServer.create({
        data: {
          spaceId,
          userId,
          botId: bot.id,
          serverId: server.id,
          allowAllTools: false,
          allowedTools: [
            { ask: "ask_assistant", direct: "assistant_chat", ordinary: "search" }[mode],
          ],
        },
      });
    }
    return server;
  }

  it("copies skills and ordinary tools without giving a duplicate either private assistant connection", async () => {
    const { api, bot, connect } = await fixture();
    const direct = await connection(bot);
    await connection(bot, { mode: "ask" });
    const ordinary = await connection(bot, { mode: "ordinary" });
    await api.bots.update({ botId: bot.id, allSkills: false, allowedSkillIds: ["notes"] });
    await connect(direct);

    const copy = await api.bots.duplicate({ botId: bot.id });
    expect(copy).toMatchObject({ allSkills: false, allowedSkillIds: ["notes"] });
    expect(copy.externalChatId).toBeNull();
    const assignments = await system.botMcpServer.findMany({
      where: { botId: copy.id },
      select: { serverId: true, allowAllTools: true, allowedTools: true },
    });
    expect(assignments).toEqual([
      { serverId: ordinary.id, allowAllTools: false, allowedTools: ["search"] },
    ]);
    await expect(connect(direct)).resolves.toMatchObject({ externalChatId: direct.id });
  });

  it("refuses to bind without local opt-in and still lets the owner disconnect", async () => {
    const { actor, bot, connect } = await fixture();
    const server = await connection(bot);
    const { bots } = client(actor, false);
    await expect(
      bots.update({
        botId: bot.id,
        externalChatId: server.id,
        externalChatRevision: server.revision,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(system.bot.findUnique({ where: { id: bot.id } })).resolves.toMatchObject({
      externalChatId: null,
    });
    await expect(connect(server)).resolves.toMatchObject({ externalChatId: server.id });
    await expect(bots.update({ botId: bot.id, externalChatId: null })).resolves.toMatchObject({
      externalChatId: null,
      externalChatRevision: null,
    });
  });

  it("pins the current assigned connection and invalidates old revisions when changing or disconnecting", async () => {
    const { api, bot, connect } = await fixture();
    const first = await connection(bot);
    const next = await connection(bot);
    await expect(
      api.bots.update({ botId: bot.id, externalChatId: first.id }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      api.bots.update({ botId: bot.id, externalChatRevision: first.revision }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(connect({ id: first.id, revision: first.revision + 1 })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(connect(first)).resolves.toMatchObject({
      externalChatId: first.id,
      externalChatRevision: first.revision,
    });
    await expect(api.bots.list()).resolves.toContainEqual(
      expect.objectContaining({
        id: bot.id,
        externalChatId: first.id,
        externalChatRevision: first.revision,
      }),
    );
    await expect(connect(next)).resolves.toMatchObject({ externalChatId: next.id });
    await expect(connect(first)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(api.bots.update({ botId: bot.id, externalChatId: null })).resolves.toMatchObject({
      externalChatId: null,
      externalChatRevision: null,
    });
    await expect(connect(next)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("requires a private owner, an assigned server, and a bot outside groups", async () => {
    const { api, bot, actor, connect } = await fixture();
    const stranger = await fixture();
    const server = await connection(bot);
    const unassigned = await connection(bot, { assign: false });
    await expect(connect(unassigned)).rejects.toMatchObject({ code: "CONFLICT" });
    const request = {
      botId: bot.id,
      externalChatId: server.id,
      externalChatRevision: server.revision,
    };
    const { organizationId } = await system.space.findUniqueOrThrow({ where: { id: bot.spaceId } });
    await system.member.create({
      data: {
        id: randomUUID(),
        organizationId,
        userId: stranger.actor.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await system.spaceMember.update({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: stranger.actor.userId } },
      data: { role: "owner" },
    });
    const guest = client({ ...stranger.actor, spaceId: actor.spaceId });
    await expect(guest.bots.update(request)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await system.botMember.create({
      data: { spaceId: bot.spaceId, botId: bot.id, userId: stranger.actor.userId },
    });
    await expect(api.bots.update(request)).rejects.toMatchObject({ code: "CONFLICT" });
    await system.botMember.deleteMany({ where: { botId: bot.id } });
    const shared = await fixture("shared");
    await expect(shared.connect(await connection(shared.bot))).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await system.space.update({ where: { id: bot.spaceId }, data: { isDefault: false } });
    await expect(api.bots.update(request)).rejects.toMatchObject({ code: "CONFLICT" });
    await system.space.update({ where: { id: bot.spaceId }, data: { isDefault: true } });
    await system.chatGroup.create({
      data: {
        spaceId: bot.spaceId,
        userId: bot.userId,
        name: "Group",
        members: { create: { botId: bot.id } },
      },
    });
    await expect(api.bots.update(request)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("keeps the binding while a run is active, blocks sharing, and can disconnect after the server is deleted", async () => {
    const { api, bot, connect } = await fixture();
    const server = await connection(bot);
    await connect(server);
    const peer = await system.bot.create({
      data: { spaceId: bot.spaceId, userId: bot.userId, name: "Peer", color: "blue" },
    });
    await expect(
      api.groups.create({ name: "Group", botIds: [bot.id, peer.id] }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await system.bot.update({ where: { id: bot.id }, data: { access: "selected" } });
    await expect(api.bots.setAccess({ botId: bot.id, access: "space" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const thread = await system.thread.findFirstOrThrow({ where: { memberBotId: bot.id } });
    const running = await system.run.create({
      data: {
        spaceId: bot.spaceId,
        userId: bot.userId,
        botId: bot.id,
        threadId: thread.id,
        status: "queued",
        trigger: "user",
        prompt: "fixture",
      },
    });
    const disconnect = () => api.bots.update({ botId: bot.id, externalChatId: null });
    await expect(disconnect()).rejects.toMatchObject({ code: "CONFLICT" });
    await system.run.update({ where: { id: running.id }, data: { status: "cancelled" } });
    await expect(
      api.bots.update({ botId: bot.id, conversationMode: "shared" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await system.mcpServer.delete({ where: { id: server.id } });
    await expect(disconnect()).resolves.toMatchObject({
      externalChatId: null,
      externalChatRevision: null,
    });
    await expect(
      api.bots.update({ botId: bot.id, conversationMode: "shared" }),
    ).resolves.toMatchObject({ conversationMode: "shared" });
  });
});
