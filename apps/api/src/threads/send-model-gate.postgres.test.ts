import { randomUUID } from "node:crypto";
import { RPCHandler } from "@orpc/server/fetch";
import { createUserDeviceToken, hashUserDeviceToken, serializeModelSecret } from "@rakazo/adapters";
import type { Actor, ThreadSnapshot } from "@rakazo/contracts";
import { MODEL_REQUIRED_SEND_ERROR } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  loadRunHistoryMessages,
  provisionMessagingIdentity,
  readAccountExport,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { botsRunOwnModels } from "../routes/shared.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("send model gate with a bot's own model (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let actor: Actor;
  let botId: string;
  let deps: RouterDeps;
  let nativeSessionId: string | undefined;
  let call: (path: string, input: Record<string, unknown>) => Promise<Response>;
  const enqueue = vi.fn().mockResolvedValue(undefined);

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    nativeSessionId = undefined;
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "test",
        address: `model-gate-${randomUUID()}`,
      }),
    );
    botId = identity.botId;
    actor = { spaceId: identity.spaceId, userId: identity.userId } as Actor;
    // A working connection, but no main model and no deployment model.
    await system.userModelCredential.create({
      data: { userId: actor.userId, provider: "openrouter", label: "Key", secretId: "fixture" },
    });
    deps = {
      prisma,
      events: createThreadEvents(prisma),
      jobs: { enqueue, cancel: vi.fn(), close: async () => undefined },
      secrets: { load: vi.fn() },
      sandbox: {},
      env: { agentRuntime: "pi", deploymentModelConfigured: false },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps));
    call = async (path, input) => {
      const { response } = await handler.handle(
        new Request(`http://127.0.0.1/rpc/threads/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: input }),
        }),
        { prefix: "/rpc", context: { actor, sessionId: nativeSessionId, nativeSessionId } },
      );
      return response!;
    };
  });
  afterEach(async () => {
    if (!actor) return;
    await system.messagingIdentity.deleteMany({ where: { userId: actor.userId } });
    await system.chatGroup.deleteMany({ where: { userId: actor.userId } });
    await system.organization.deleteMany({ where: { id: actor.spaceId } });
    await system.user.deleteMany({ where: { id: actor.userId } });
  });
  afterAll(async () => {
    await close?.();
  });

  const send = (input: Record<string, unknown>) => call("send", input);
  const useModel = (id: string, modelProvider: string | null) =>
    system.bot.update({
      where: { id },
      data: { modelProvider, modelId: modelProvider ? "openai/gpt-4o" : null },
    });
  const expectRefused = async (response: Response) => {
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      json: { message: MODEL_REQUIRED_SEND_ERROR },
    });
  };
  const userMessages = (threadId: string) =>
    system.message.count({ where: { threadId, role: "user" } });
  /** Reacts 👍 to a fresh reply from `author` and returns the runs the reaction started. */
  const react = async (target: Record<string, string>, threadId: string, author: string) => {
    await system.run.updateMany({ where: { threadId }, data: { status: "completed" } });
    const reply = await createThreadMessage(system, {
      threadId,
      role: "bot",
      botId: author,
      blocks: [{ kind: "text", text: "Done." }],
    });
    const response = await call("react", {
      ...target,
      messageId: reply.id,
      reaction: "👍",
      clientNonce: randomUUID(),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { json: { runIds: string[] } }).json.runIds;
  };

  describe("phone origin of a private message", () => {
    let sessionId: string;
    let threadId: string;
    const phone = async (login = sessionId) => {
      const token = createUserDeviceToken();
      const { id } = await system.userDevice.create({
        data: {
          userId: actor.userId,
          kind: "mobile",
          name: "Twin",
          sessionId: login,
          platform: "android",
          tokenHash: hashUserDeviceToken(token),
        },
      });
      return { id, token };
    };
    beforeEach(async () => {
      sessionId = randomUUID();
      nativeSessionId = sessionId;
      await system.session.create({
        data: {
          id: sessionId,
          userId: actor.userId,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await system.bot.update({
        where: { id: botId },
        data: {
          conversationMode: "private",
          modelProvider: "openrouter",
          modelId: "openai/gpt-4o",
        },
      });
      const response = await call("get", { botId });
      const { json } = (await response.json()) as { json: ThreadSnapshot };
      threadId = json.threadId;
    });
    const submit = async (clientNonce: string, deviceToken?: string, extra = {}) => {
      const response = await send({
        botId,
        expectedThreadId: threadId,
        text: "Hello",
        clientNonce,
        deviceToken,
        ...extra,
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const origin = async (nonce: string) => {
      const rows = await system.$queryRaw<{ device: string | null; login: string | null }[]>`
        SELECT "sourceDeviceId" AS device, "sourceDeviceSessionId" AS login FROM messages
        WHERE "threadId" = ${threadId} AND "clientNonce" = ${nonce}`;
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    it("keeps the first phone on the original message only, even when a twin retries", async () => {
      const a = await phone();
      const b = await phone();
      const nonce = randomUUID();
      const sent = await submit(nonce, a.token);
      expect(await submit(nonce, b.token)).toEqual(sent);
      expect(await origin(nonce)).toEqual({ device: a.id, login: sessionId });
      const run = await system.run.findFirstOrThrow({ where: { threadId, trigger: "user" } });
      const message = await system.message.findUniqueOrThrow({
        where: { id: run.sourceMessageId! },
      });
      expect(message.clientNonce).toBe(nonce);
      const visible = JSON.stringify([
        sent,
        message,
        run,
        await (await call("get", { botId })).json(),
        await system.event.findMany({ where: { threadId } }),
        await readAccountExport(system, actor.userId),
        await loadRunHistoryMessages(system, run, 20),
        enqueue.mock.calls,
      ]);
      for (const privateValue of [
        a.token,
        a.id,
        sessionId,
        "sourceDeviceId",
        "sourceDeviceSessionId",
      ])
        expect(visible).not.toContain(privateValue);
    });
    it("cannot add a phone to an old client's receipt or to steering input", async () => {
      const a = await phone();
      const nonce = randomUUID();
      const first = await submit(nonce);
      expect(await submit(nonce, a.token)).toEqual(first);
      expect(await origin(nonce)).toEqual({ device: null, login: null });
      const followup = randomUUID();
      await submit(followup, a.token);
      expect(await system.steeringMessage.count({ where: { botId } })).toBe(1);
      expect(await origin(followup)).toEqual({ device: null, login: null });
    });
    it("sends normally with no origin for a different login's credential or a self-reported id", async () => {
      const a = await phone(randomUUID());
      const nonce = randomUUID();
      await submit(nonce, a.token, { sourceDeviceId: a.id, sourceDeviceSessionId: sessionId });
      expect(await origin(nonce)).toEqual({ device: null, login: null });
    });
    it("does not treat a quoted reply as an independent message", async () => {
      const a = await phone();
      const nonce = randomUUID();
      await submit(nonce, a.token, { replyToMessageId: randomUUID() });
      expect(await origin(nonce)).toEqual({ device: null, login: null });
    });
  });

  it("starts a bot's turn on its own connected model, and refuses one without it", async () => {
    const thread = await system.thread.findFirstOrThrow({ where: { botId } });
    // A bot that follows the main model is still refused.
    await expectRefused(await send({ botId, text: "follows main" }));

    await useModel(botId, "openrouter");
    const accepted = await send({ botId, text: "own model" });
    expect(accepted.status).toBe(200);
    expect(enqueue).toHaveBeenCalled();
    expect(await userMessages(thread.id)).toBe(1);
    // A reaction to its reply starts a turn too.
    expect(await react({ botId }, thread.id, botId)).toHaveLength(1);

    // A provider without a model follows the main model.
    await system.bot.update({ where: { id: botId }, data: { modelId: null } });
    await expectRefused(await send({ botId, text: "no model id" }));
    expect(await react({ botId }, thread.id, botId)).toEqual([]);
    // Its model is set, but no connection serves that provider.
    await useModel(botId, "anthropic");
    await expectRefused(await send({ botId, text: "no connection" }));
    // The connection is gone.
    await useModel(botId, "openrouter");
    await system.userModelCredential.deleteMany({ where: { userId: actor.userId } });
    await expectRefused(await send({ botId, text: "disconnected" }));
    // The accepted send and the two reactions; no refused send was saved.
    expect(await userMessages(thread.id)).toBe(3);
  });

  it("lets a bare stop end active work without a model, and refuses it when idle", async () => {
    const thread = await system.thread.findFirstOrThrow({ where: { botId } });
    await expectRefused(await send({ botId, text: "stop" }));
    const work = { spaceId: actor.spaceId, botId, threadId: thread.id, userId: actor.userId };
    const task = await system.task.create({ data: { ...work, prompt: "work", status: "queued" } });
    const run = await system.run.create({
      data: { ...work, taskId: task.id, status: "running", trigger: "user" },
    });
    await expectRefused(await send({ botId, text: "stop please" }));
    expect((await send({ botId, text: "Stop now" })).status).toBe(200);
    expect((await system.run.findUniqueOrThrow({ where: { id: run.id } })).status).toBe(
      "cancelled",
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(await userMessages(thread.id)).toBe(1);
  });

  it("shares credential reads only for matching choices within one send", async () => {
    const beta = await system.bot.create({
      data: { spaceId: actor.spaceId, userId: actor.userId, name: "Beta", color: "primary" },
    });
    await useModel(botId, "openrouter");
    await useModel(beta.id, "openrouter");
    let reads = 0;
    const reader = prisma.$extends({
      query: {
        userModelCredential: {
          async findMany({ args, query }) {
            reads++;
            return query(args);
          },
        },
      },
    }) as PrismaClient;
    const check = () =>
      runAsTenant(actor, () =>
        botsRunOwnModels({ ...deps, prisma: reader }, actor, [botId, beta.id]),
      );
    expect(await check()).toBe(true);
    expect(reads).toBe(1);
    await useModel(beta.id, "anthropic");
    expect(await check()).toBe(false);
    expect(reads).toBe(3);
  });

  it("opens a shared connection once for different models and reads it again on the next send", async () => {
    const { userId, spaceId } = actor;
    const provider = "openai-compatible";
    const secret = await system.secret.create({
      data: { userId, kind: "model", ciphertext: "fixture" },
    });
    await system.userModelCredential.create({
      data: { userId, provider, label: "Shared", secretId: secret.id },
    });
    await system.bot.update({
      where: { id: botId },
      data: { modelProvider: provider, modelId: "first" },
    });
    const beta = await system.bot.create({
      data: {
        spaceId,
        userId,
        name: "Beta",
        color: "primary",
        modelProvider: provider,
        modelId: "second",
      },
    });
    const load = vi.mocked(deps.secrets.load).mockResolvedValue(
      serializeModelSecret({
        kind: "openai_compatible",
        baseUrl: "https://models.example.test/v1",
        apiKey: "fixture",
        enabledModelIds: ["first", "second"],
      }),
    );
    const check = () => runAsTenant(actor, () => botsRunOwnModels(deps, actor, [botId, beta.id]));
    expect(await check()).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await check()).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("lets a group send through only when every bot it wakes runs its own model", async () => {
    await system.bot.update({ where: { id: botId }, data: { name: "Alpha" } });
    await useModel(botId, "openrouter");
    const beta = await system.bot.create({
      data: { spaceId: actor.spaceId, userId: actor.userId, name: "Beta", color: "primary" },
    });
    const group = await system.chatGroup.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name: "Group",
        members: { create: [{ botId }, { botId: beta.id }] },
        thread: { create: { spaceId: actor.spaceId, userId: actor.userId } },
      },
      include: { thread: true },
    });

    expect((await send({ groupId: group.id, text: "@Alpha hello" })).status).toBe(200);
    await expectRefused(await send({ groupId: group.id, text: "@Beta hello" }));
    await expectRefused(await send({ groupId: group.id, text: "@everyone hello" }));
    const stop = () =>
      send({ groupId: group.id, text: "stop", mentions: [{ kind: "bot", id: beta.id }] });
    // A "stop" while Alpha works needs no model: it stops that work.
    expect((await stop()).status).toBe(200);
    // With nothing left working it is no stop, so a bot without a model still refuses it.
    await expectRefused(await stop());
    await expectRefused(
      await send({ groupId: group.id, text: "hello", mentions: [{ kind: "bot", id: beta.id }] }),
    );
    // A message that names nobody wakes every member, Beta included.
    await expectRefused(await send({ groupId: group.id, text: "hello" }));
    expect(await userMessages(group.thread!.id)).toBe(2);
    // A reply to a member's message wakes that member alone.
    const reply = (author: string) =>
      createThreadMessage(system, {
        threadId: group.thread!.id,
        role: "bot",
        botId: author,
        blocks: [{ kind: "text", text: "Which colour?" }],
      });
    const alphaReply = await reply(botId);
    const betaReply = await reply(beta.id);
    expect(
      (await send({ groupId: group.id, text: "blue", replyToMessageId: alphaReply.id })).status,
    ).toBe(200);
    await expectRefused(
      await send({ groupId: group.id, text: "blue", replyToMessageId: betaReply.id }),
    );
    expect(await userMessages(group.thread!.id)).toBe(3);
    // A reaction wakes the bot that wrote the message.
    expect(await react({ groupId: group.id }, group.thread!.id, beta.id)).toEqual([]);
    expect(await react({ groupId: group.id }, group.thread!.id, botId)).toHaveLength(1);
  });
});
