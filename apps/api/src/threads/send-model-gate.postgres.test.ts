import { randomUUID } from "node:crypto";
import { RPCHandler } from "@orpc/server/fetch";
import { pilotRuntimeForBot } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { MODEL_REQUIRED_SEND_ERROR, resolveComposerSendPlan } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessage,
  leaveSpace,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  setBotPrimaryRuntimePreference,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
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
        { prefix: "/rpc", context: { actor, sessionId: "fixture-app-session" } },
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
    "requires the new owner's own grant after a departing member's bot is transferred",
    async () => {
      const formerOwner = `resume-former-${randomUUID()}`;
      const { organizationId } = await system.space.findUniqueOrThrow({
        where: { id: actor.spaceId },
        select: { organizationId: true },
      });
      await system.user.create({
        data: { id: formerOwner, name: "Former owner", email: `${formerOwner}@example.test` },
      });
      try {
        const membership = {
          organizationId,
          userId: formerOwner,
          role: "guest",
          createdAt: new Date(),
        };
        await system.member.create({ data: { ...membership, id: randomUUID() } });
        await system.spaceMember.upsert({
          where: { spaceId_userId: { spaceId: actor.spaceId, userId: formerOwner } },
          create: { ...membership, spaceId: actor.spaceId, id: randomUUID() },
          update: { role: "guest" },
        });
        const thread = await system.thread.findFirstOrThrow({ where: { botId } });
        await system.bot.update({ where: { id: botId }, data: { userId: formerOwner } });
        await system.thread.update({ where: { id: thread.id }, data: { userId: formerOwner } });
        vi.stubEnv("PRIMARY_RUNTIME_PILOT_BOT_IDS", botId);
        vi.stubEnv("PRIMARY_RUNTIME_PILOT_LAUNCHER", process.execPath);
        vi.stubEnv(
          "PRIMARY_RUNTIME_PILOT_DM_RESUME_GRANTS",
          `${botId}=${formerOwner}=fixture-former-grant`,
        );
        await leaveSpace(prisma, { spaceId: actor.spaceId, userId: formerOwner });
        expect(await system.bot.findUniqueOrThrow({ where: { id: botId } })).toMatchObject({
          userId: actor.userId,
        });
        const connection = await system.userModelCredential.create({
          data: {
            userId: actor.userId,
            provider: "anthropic",
            label: "New owner fixture",
            secretId: "unused-fixture",
          },
        });
        await system.bot.update({
          where: { id: botId },
          data: {
            modelProvider: "anthropic",
            modelId: "claude-sonnet-4-6",
            modelCredentialId: connection.id,
          },
        });
        const native = pilotRuntimeForBot(botId)!;
        await expect(changeRuntime(native, 0)).resolves.toMatchObject({ status: "changed" });
        const prior = await directSend(await dmTarget(), true);
        const priorRun = await system.run.findUniqueOrThrow({ where: { id: prior.runId! } });
        expect(priorRun).toMatchObject({
          primaryRuntime: native,
          userId: actor.userId,
          modelCredentialId: connection.id,
          nativeDmResumeGrant: null,
        });
        await system.run.update({ where: { id: priorRun.id }, data: { status: "completed" } });

        vi.stubEnv(
          "PRIMARY_RUNTIME_PILOT_DM_RESUME_GRANTS",
          `${botId}=${actor.userId}=fixture-new-grant`,
        );
        const fresh = await directSend(await dmTarget(), true);
        const freshRun = await system.run.findUniqueOrThrow({ where: { id: fresh.runId! } });
        expect(freshRun.nativeDmResumeGrant).toMatch(/^[0-9a-f]{64}$/);
      } finally {
        await system.user.delete({ where: { id: formerOwner } });
      }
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

  it.each([
    ["Project Pilot", "stop"],
    ["产品 经理", "停下"],
  ])("stops only %s through the signed-in composer RPC without a model", async (name, command) => {
    const pilot = await system.bot.create({
      data: { spaceId: actor.spaceId, userId: actor.userId, name, color: "primary" },
    });
    vi.stubEnv("PRIMARY_RUNTIME_PILOT_BOT_IDS", pilot.id);
    vi.stubEnv("PRIMARY_RUNTIME_PILOT_GROUP_BOT_IDS", pilot.id);
    const runtime = pilotRuntimeForBot(pilot.id);
    if (!runtime) throw new Error("Expected a fixture pilot runtime");
    const group = await system.chatGroup.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        name: "Fixture group",
        members: { create: [{ botId }, { botId: pilot.id }] },
        thread: { create: { spaceId: actor.spaceId, userId: actor.userId } },
      },
      include: { thread: true },
    });
    const threadId = group.thread!.id;
    const running = async (memberId: string, primaryRuntime?: string) => {
      const work = { spaceId: actor.spaceId, userId: actor.userId, botId: memberId, threadId };
      const task = await system.task.create({
        data: { ...work, prompt: "fixture", status: "running" },
      });
      return system.run.create({
        data: { ...work, taskId: task.id, status: "running", trigger: "user", primaryRuntime },
      });
    };
    const other = await running(botId);
    const wanted = await running(pilot.id, runtime);
    const request = (words: string) => {
      const plan = resolveComposerSendPlan({
        text: `@${name} ${words}`,
        mentions: [{ id: pilot.id, kind: "bot", name }],
        hasAttachments: false,
      });
      return { groupId: group.id, text: plan.trimmed, mentions: plan.mentionPayload };
    };
    const stop = { ...request(command), clientNonce: randomUUID() };
    expect(stop.text).toBe(`@${name} ${command}`);
    expect(stop.mentions).toEqual([{ kind: "bot", id: pilot.id }]);
    await expectRefused(
      await send({ ...stop, text: `@Unknown ${command}`, clientNonce: randomUUID() }),
    );
    await expectRefused(await send(request("review the release")));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await send(stop);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ json: { runId: wanted.id } });
    }
    expect(await system.run.findUniqueOrThrow({ where: { id: wanted.id } })).toMatchObject({
      status: "cancelled",
    });
    expect(await system.run.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({
      status: "running",
    });
    expect(await system.run.count({ where: { threadId } })).toBe(2);
    expect(await userMessages(threadId)).toBe(1);
    expect(enqueue).not.toHaveBeenCalled();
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
