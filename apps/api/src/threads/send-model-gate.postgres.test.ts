import { randomUUID } from "node:crypto";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { pilotRuntimeForBot } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { MODEL_REQUIRED_SEND_ERROR } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  nativeDmProfileRevision,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  setBotPrimaryRuntimePreference,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";
import type { ThreadTarget } from "./thread-target.js";
import { resolveThreadTarget, sendThreadMessage } from "./thread-target.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("send model gate with a bot's own model (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let actor: Actor;
  let botId: string;
  let call: (path: string, input: Record<string, unknown>, viewer?: Actor) => Promise<Response>;
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const loadSecret = vi.fn();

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
    loadSecret.mockReset();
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
    const deps = {
      prisma,
      events: createThreadEvents(prisma),
      jobs: { enqueue, cancel: vi.fn(), close: async () => undefined },
      secrets: { load: loadSecret },
      sandbox: {},
      env: { agentRuntime: "pi", deploymentModelConfigured: false },
    } as unknown as RouterDeps;
    const handler = new RPCHandler(createRouter(deps), {
      clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
    });
    call = async (path, input, viewer = actor) => {
      const { response } = await handler.handle(
        new Request(`http://127.0.0.1/rpc/${path.includes("/") ? path : `threads/${path}`}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ json: input }),
        }),
        { prefix: "/rpc", context: { actor: viewer } },
      );
      return response!;
    };
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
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

  const dmTarget = () => runAsTenant(actor, () => resolveThreadTarget(prisma, actor, { botId }));
  const changeRuntime = (preference: string | null, expectedRevision: number) =>
    runAsTenant(actor, () =>
      setBotPrimaryRuntimePreference(prisma, {
        botId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        preference,
        expectedRevision,
      }),
    );
  const directSend = (
    target: ThreadTarget,
    signedInApp: boolean,
    mentions?: Parameters<typeof sendThreadMessage>[3]["mentions"],
  ) =>
    runAsTenant(actor, () =>
      sendThreadMessage(
        {
          prisma,
          events: createThreadEvents(prisma),
          jobs: { enqueue } as never,
          sandbox: {} as never,
          signedInApp,
        },
        actor,
        target,
        { text: "Use the selected runtime.", clientNonce: randomUUID(), mentions },
      ),
    );

  it.skipIf(process.platform !== "linux")(
    "pins the exact enrolled DM runtime, account and preference revision on admission",
    async () => {
      vi.stubEnv("PRIMARY_RUNTIME_PILOT_BOT_IDS", botId);
      vi.stubEnv("PRIMARY_RUNTIME_PILOT_LAUNCHER", process.execPath);
      const native = pilotRuntimeForBot(botId)!;
      const credential = await system.userModelCredential.create({
        data: {
          userId: actor.userId,
          provider: "anthropic",
          label: "Native fixture",
          secretId: "unused-fixture",
        },
      });
      await system.bot.update({
        where: { id: botId },
        data: {
          modelProvider: "anthropic",
          modelId: "claude-sonnet-4-6",
          modelCredentialId: credential.id,
        },
      });
      await expect(changeRuntime(native, 0)).resolves.toEqual({ status: "changed", revision: 1 });
      const result = await directSend(await dmTarget(), true);
      expect(await system.run.findUniqueOrThrow({ where: { id: result.runId! } })).toMatchObject({
        botId,
        primaryRuntime: native,
        primaryRuntimeRevision: 1,
        modelPinned: true,
        modelCredentialId: credential.id,
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "stores a new group runtime pin after switching away and back, without removing chat history",
    async () => {
      vi.stubEnv("PRIMARY_RUNTIME_PILOT_BOT_IDS", botId);
      vi.stubEnv("PRIMARY_RUNTIME_PILOT_GROUP_BOT_IDS", botId);
      vi.stubEnv("PRIMARY_RUNTIME_PILOT_LAUNCHER", process.execPath);
      const native = pilotRuntimeForBot(botId)!;
      const credential = await system.userModelCredential.create({
        data: {
          userId: actor.userId,
          provider: "anthropic",
          label: "Group fixture",
          secretId: "unused-group-fixture",
        },
      });
      await system.bot.update({
        where: { id: botId },
        data: {
          modelProvider: "anthropic",
          modelId: "claude-sonnet-4-6",
          modelCredentialId: credential.id,
        },
      });
      const peer = await system.bot.create({
        data: { spaceId: actor.spaceId, userId: actor.userId, name: "Peer", color: "primary" },
      });
      const group = await system.chatGroup.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          name: "Group",
          members: { create: [{ botId }, { botId: peer.id }] },
          thread: { create: { spaceId: actor.spaceId, userId: actor.userId } },
        },
      });
      const mention = async () => {
        const target = await runAsTenant(actor, () =>
          resolveThreadTarget(prisma, actor, { groupId: group.id }),
        );
        const { runId } = await directSend(target, true, [{ kind: "bot", id: botId }]);
        return system.run.findUniqueOrThrow({ where: { id: runId! } });
      };
      await changeRuntime(native, 0);
      const prior = await mention();
      expect(prior).toMatchObject({
        botId,
        primaryRuntime: native,
        primaryRuntimeRevision: 1,
        modelCredentialId: credential.id,
      });
      await system.run.update({ where: { id: prior.id }, data: { status: "completed" } });
      await changeRuntime("pi", 1);
      await changeRuntime(native, 2);

      const current = await mention();
      expect(current).toMatchObject({
        botId,
        primaryRuntime: native,
        primaryRuntimeRevision: 3,
        modelCredentialId: credential.id,
      });
      expect(await userMessages(prior.threadId)).toBe(2);
    },
  );

  it("preserves the selected runtime on a partial bot profile update", async () => {
    const connection = await system.userModelCredential.create({
      data: {
        userId: actor.userId,
        provider: "anthropic",
        label: "Named fixture key",
        secretId: randomUUID(),
      },
    });
    const binding = {
      primaryRuntimePreference: "claude-agent",
      primaryRuntimeRevision: 3,
      modelProvider: "anthropic",
      modelId: "claude-sonnet-4-6",
      modelCredentialId: connection.id,
    };
    const before = await system.bot.update({
      where: { id: botId },
      data: { ...binding, instructions: "Old instructions" },
    });

    // Exact uses this partial bots/update request for profile edits.
    const reply = await call("bots/update", {
      botId,
      name: "Renamed",
      instructions: "New instructions",
      expectedInstructions: before.instructions,
    });
    expect(reply.status).toBe(200);
    const updated = await system.bot.findUniqueOrThrow({ where: { id: botId } });
    expect(updated).toMatchObject({
      ...binding,
      name: "Renamed",
      instructions: "New instructions",
    });
    expect(nativeDmProfileRevision(updated)).not.toBe(nativeDmProfileRevision(before));
  });

  it("limits runtime settings and account details to the bot owner", async () => {
    const readerId = randomUUID();
    const space = await system.space.findUniqueOrThrow({ where: { id: actor.spaceId } });
    await system.user.create({
      data: { id: readerId, name: "Reader", email: `${readerId}@rakazo.test`, emailVerified: true },
    });
    try {
      const membership = {
        userId: readerId,
        organizationId: space.organizationId,
        role: "member",
        createdAt: new Date(),
      };
      await system.member.create({ data: { id: randomUUID(), ...membership } });
      await system.spaceMember.upsert({
        where: { spaceId_userId: { spaceId: space.id, userId: readerId } },
        update: {},
        create: { id: randomUUID(), spaceId: space.id, ...membership },
      });
      const viewer = { ...actor, userId: readerId };
      const read = await call("bots/primaryRuntime", { botId }, viewer);
      expect(read.status).toBe(404);
      expect(await read.text()).not.toContain("connectionLabel");
      const write = await call(
        "bots/setPrimaryRuntime",
        {
          botId,
          preference: "pi",
          expectedRevision: 0,
          expectedModel: { modelProvider: null, modelId: null, modelCredentialId: null },
        },
        viewer,
      );
      expect(write.status).toBe(404);
      expect(await system.bot.findUniqueOrThrow({ where: { id: botId } })).toMatchObject({
        primaryRuntimePreference: null,
        primaryRuntimeRevision: 0,
      });
    } finally {
      await system.user.delete({ where: { id: readerId } });
    }
  });

  it.skipIf(process.platform !== "linux")(
    "returns committed versions and refuses an old runtime or a changed account",
    async () => {
      vi.stubEnv("PRIMARY_RUNTIME_PILOT_BOT_IDS", botId);
      vi.stubEnv("PRIMARY_RUNTIME_PILOT_LAUNCHER", process.execPath);
      loadSecret.mockResolvedValue(JSON.stringify({ kind: "api_key", key: "fixture-native-key" }));
      const connection = async (label: string) => {
        const secret = await system.secret.create({
          data: { userId: actor.userId, kind: "model", ciphertext: "fixture-only" },
        });
        return system.userModelCredential.create({
          data: { userId: actor.userId, provider: "anthropic", label, secretId: secret.id },
        });
      };
      const [a, b] = await Promise.all([connection("Work"), connection("Personal")]);
      const binding = (id: string) => ({
        modelProvider: "anthropic",
        modelId: "claude-sonnet-4-6",
        modelCredentialId: id,
      });
      await system.bot.update({ where: { id: botId }, data: binding(a.id) });
      const read = await call("bots/primaryRuntime", { botId });
      expect(read.status).toBe(200);
      const readBody = await read.json();
      expect(readBody).toMatchObject({
        json: {
          preference: null,
          revision: 0,
          direct: "claude-agent",
          group: "pi",
          connectionLabel: "Work",
          model: binding(a.id),
          canSelectClaude: true,
        },
      });
      expect(JSON.stringify(readBody)).not.toContain("fixture-native-key");
      expect(JSON.stringify(readBody)).not.toContain(a.secretId);
      const write = async (preference: string | null, expectedRevision: number, id = a.id) => {
        const r = await call("bots/setPrimaryRuntime", {
          botId,
          preference,
          expectedRevision,
          expectedModel: binding(id),
        });
        expect(r.status).toBe(200);
        return r.json();
      };
      expect(await write("pi", 0)).toMatchObject({
        json: {
          status: "changed",
          committedRevision: 1,
          settings: { preference: "pi", revision: 1 },
        },
      });
      expect(await write("pi", 1)).toMatchObject({
        json: { status: "unchanged", committedRevision: 1 },
      });
      expect(await write("claude-agent", 0)).toMatchObject({
        json: {
          status: "conflict",
          committedRevision: null,
          settings: { preference: "pi", revision: 1 },
        },
      });
      await system.bot.update({ where: { id: botId }, data: binding(b.id) });
      expect(await write("claude-agent", 1)).toMatchObject({
        json: {
          status: "conflict",
          committedRevision: null,
          settings: { connectionLabel: "Personal", model: binding(b.id) },
        },
      });
      expect(await write("claude-agent", 1, b.id)).toMatchObject({
        json: {
          status: "changed",
          committedRevision: 2,
          settings: { direct: "claude-agent", group: "unavailable" },
        },
      });
      expect(await write(null, 2, b.id)).toMatchObject({
        json: {
          status: "changed",
          committedRevision: 3,
          settings: { preference: null, model: binding(b.id) },
        },
      });
      loadSecret.mockResolvedValue(JSON.stringify({ kind: "oauth", reconnectRequired: true }));
      const unavailable = await call("bots/primaryRuntime", { botId });
      expect(await unavailable.json()).toMatchObject({
        json: { direct: "unavailable", group: "pi", canSelectClaude: false },
      });
      const denied = await call("bots/setPrimaryRuntime", {
        botId,
        preference: "claude-agent",
        expectedRevision: 3,
        expectedModel: binding(b.id),
      });
      expect(denied.status).toBe(400);
    },
  );

  it("routes an enrolled bot explicitly set to Pi without steering an older native run", async () => {
    vi.stubEnv("PRIMARY_RUNTIME_PILOT_BOT_IDS", botId);
    const native = pilotRuntimeForBot(botId)!;
    await useModel(botId, "openrouter");
    const { threadId } = await dmTarget();
    const work = { spaceId: actor.spaceId, botId, threadId, userId: actor.userId };
    const task = await system.task.create({
      data: { ...work, prompt: "older", status: "running" },
    });
    const prior = await system.run.create({
      data: {
        ...work,
        taskId: task.id,
        status: "running",
        trigger: "user",
        primaryRuntime: native,
      },
    });
    await expect(changeRuntime("pi", 0)).resolves.toEqual({ status: "changed", revision: 1 });
    const response = await send({ botId, text: "A normal Pi send after switching" });
    expect(response.status).toBe(200);
    const { json } = (await response.json()) as { json: { runId: string } };
    expect(json.runId).not.toBe(prior.id);
    expect(await system.run.findUniqueOrThrow({ where: { id: json.runId } })).toMatchObject({
      primaryRuntime: null,
    });
  });

  it("rechecks the app-only gate under the DM lock when the preference changed after targeting", async () => {
    vi.stubEnv("PRIMARY_RUNTIME_PILOT_BOT_IDS", botId);
    await changeRuntime("pi", 0);
    const priorTarget = await dmTarget();
    await changeRuntime(pilotRuntimeForBot(botId)!, 1);
    await expect(directSend(priorTarget, false)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await userMessages(priorTarget.threadId)).toBe(0);
  });

  it("rejects a saved native preference with no current enrolment rather than running Pi", async () => {
    vi.stubEnv("PRIMARY_RUNTIME_PILOT_BOT_IDS", botId);
    await changeRuntime(pilotRuntimeForBot(botId)!, 0);
    vi.stubEnv("PRIMARY_RUNTIME_PILOT_BOT_IDS", "");
    const target = await dmTarget();
    await expect(directSend(target, true)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "The primary runtime pilot is not available on this deployment.",
    });
    expect(await userMessages(target.threadId)).toBe(0);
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
