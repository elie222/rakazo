import { randomUUID } from "node:crypto";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createGroupRepos,
  createRepos,
  createThreadEvents,
  createThreadMessage,
  createThreadMessageInTransaction,
  finalizeRun,
  lockRows,
  provisionMessagingIdentity,
  queueChatTurn,
  runAsSystem,
  runAsTenant,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";
import { resolveThreadTarget } from "./thread-target.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("threads.retry (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let actor: Actor;
  let botId: string;
  let threadId: string;
  let env: {
    agentRuntime: string;
    deploymentModelConfigured: boolean;
    localAssistantChat: boolean;
  };
  let call: (path: string, input: Record<string, unknown>, viewer?: Actor) => Promise<Response>;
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
        address: `thread-retry-${randomUUID()}`,
      }),
    );
    botId = identity.botId;
    actor = { spaceId: identity.spaceId, userId: identity.userId } as Actor;
    threadId = (await system.thread.findFirstOrThrow({ where: { botId } })).id;
    env = { agentRuntime: "scripted", deploymentModelConfigured: false, localAssistantChat: true };
    const deps = {
      prisma,
      events: createThreadEvents(prisma),
      jobs: { enqueue, cancel: vi.fn(), close: async () => undefined },
      secrets: { load: vi.fn() },
      sandbox: {},
      env,
    } as unknown as RouterDeps;
    // Domain errors answer with their own status, as in the app.
    const handler = new RPCHandler(createRouter(deps), {
      clientInterceptors: [onError((error, { path }) => handleRpcError(error, path))],
    });
    call = async (path, input, viewer = actor) => {
      const { response } = await handler.handle(
        new Request(`http://127.0.0.1/rpc/threads/${path}`, {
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
    if (!actor) return;
    await system.messagingIdentity.deleteMany({ where: { userId: actor.userId } });
    await system.organization.deleteMany({ where: { id: actor.spaceId } });
    await system.user.deleteMany({ where: { id: actor.userId } });
  });
  afterAll(async () => {
    await close?.();
  });

  const savePeerUpdate = () =>
    createThreadMessage(system, {
      threadId,
      role: "user",
      blocks: [
        {
          kind: "bot_message_received",
          fromBotId: "bot-peer",
          fromBotName: "Reviewer",
          text: "I filed the review.",
        },
      ],
    });

  /** A typed message whose reply failed. */
  const failedReply = async ({
    trigger = "user",
    retryable = true,
    hasSource = true,
    hasFollowUp = false,
    hasSavedPeerUpdate = false,
    externalChat,
  }: {
    trigger?: string;
    retryable?: boolean;
    hasSource?: boolean;
    hasFollowUp?: boolean;
    hasSavedPeerUpdate?: boolean;
    externalChat?: { externalChatId: string; externalChatRevision: number };
  } = {}) => {
    const message = await createThreadMessage(system, {
      threadId,
      role: "user",
      authorUserId: actor.userId,
      blocks: [{ kind: "text", text: "Summarize the open tickets." }],
    });
    const work = { spaceId: actor.spaceId, botId, threadId, userId: actor.userId };
    const task = {
      id: crypto.randomUUID(),
      ...work,
      prompt: "Summarize the open tickets.",
      status: "running",
    };
    const run = await system.run.create({
      data: {
        ...work,
        taskId: task.id,
        prompt: task.prompt,
        status: "running",
        trigger,
        sourceMessageId: hasSource ? message.id : null,
        leaseOwner: "test-worker",
        leaseFence: 1,
        ...(externalChat ?? {
          modelProvider: "openrouter",
          modelId: "openai/gpt-4o",
          modelPinned: true,
        }),
      },
    });
    await system.message.update({ where: { id: message.id }, data: { runId: run.id } });
    if (hasFollowUp) {
      await createThreadMessage(system, {
        threadId,
        role: "user",
        authorUserId: actor.userId,
        blocks: [{ kind: "text", text: "Only the urgent tickets." }],
      });
    }
    if (hasSavedPeerUpdate) await savePeerUpdate();
    const attempt = await system.attempt.create({
      data: { runId: run.id, fence: 1, status: "running" },
    });
    await finalizeRun(system, {
      ...work,
      runId: run.id,
      taskId: task.id,
      attemptId: attempt.id,
      leaseOwner: "test-worker",
      leaseFence: 1,
      outcome: "failed",
      error: "terminated",
      retryable,
    });
    return { message, run };
  };
  const retry = async (runId: string) => {
    const response = await call("retry", { botId, runId });
    return { status: response.status, body: (await response.json()) as { json: unknown } };
  };

  const useGroupThread = async () => {
    const group = await runAsTenant(actor, async () => {
      const peer = await createRepos(prisma).createBot(actor, {
        name: "Test peer",
        description: "",
        instructions: "",
        notifyOnFinish: false,
      });
      return createGroupRepos(prisma).createGroup(actor, {
        name: "Test group",
        botIds: [botId, peer.id],
      });
    });
    threadId = (await system.thread.findFirstOrThrow({ where: { groupId: group.id } })).id;
    return group.id;
  };

  const bindExternalChat = async () => {
    const expected = { id: randomUUID(), revision: 4 };
    const externalChat = { externalChatId: expected.id, externalChatRevision: expected.revision };
    await system.bot.update({
      where: { id: botId },
      data: { conversationMode: "private", ...externalChat },
    });
    const target = await runAsTenant(actor, () => resolveThreadTarget(prisma, actor, { botId }));
    threadId = target.threadId;
    return { expected, externalChat };
  };

  const directSend = (input: Record<string, unknown> = {}) =>
    call("send", { botId, text: "Tell me a story.", ...input });

  it("refuses sends and retries on a direct binding without the local opt-in", async () => {
    const { expected, externalChat } = await bindExternalChat();
    const { run } = await failedReply({ externalChat });
    env.localAssistantChat = false;

    expect((await directSend({ expectedExternalChat: expected })).status).toBe(403);
    expect((await retry(run.id)).status).toBe(403);
    expect(await system.run.count({ where: { threadId } })).toBe(1);
    expect(await system.message.count({ where: { threadId } })).toBe(1);
    expect(enqueue).not.toHaveBeenCalled();

    await system.bot.update({
      where: { id: botId },
      data: { externalChatId: null, externalChatRevision: null },
    });
    expect((await directSend()).status).toBe(200);
  });

  it("admits a pinned owner reply without a model and replays the same nonce", async () => {
    env.agentRuntime = "pi";
    expect((await directSend()).status).toBe(400);
    const { expected, externalChat } = await bindExternalChat();
    const clientNonce = randomUUID();
    const input = { expectedExternalChat: expected, clientNonce };
    const first = await directSend(input);
    expect(first.status).toBe(200);
    const receipt = await first.json();
    const duplicate = await directSend(input);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual(receipt);
    const stored = await system.run.findMany({
      where: { threadId },
      select: {
        externalChatId: true,
        externalChatRevision: true,
        userId: true,
        trigger: true,
        sourceMessage: { select: { blocks: true, authorUserId: true } },
      },
    });
    expect(stored).toEqual([
      {
        ...externalChat,
        userId: actor.userId,
        trigger: "user",
        sourceMessage: {
          authorUserId: actor.userId,
          blocks: [{ kind: "text", text: "Tell me a story." }],
        },
      },
    ]);
  });

  it("rejects stale send intent when binding, switching revisions, and unbinding", async () => {
    const { expected } = await bindExternalChat();
    expect((await directSend()).status).toBe(409);
    expect((await directSend({ expectedExternalChat: { ...expected, revision: 3 } })).status).toBe(
      409,
    );
    const clientNonce = randomUUID();
    expect((await directSend({ expectedExternalChat: expected, clientNonce })).status).toBe(200);
    await system.bot.update({
      where: { id: botId },
      data: { externalChatId: null, externalChatRevision: null },
    });
    expect((await directSend({ expectedExternalChat: expected, clientNonce })).status).toBe(409);
    expect((await directSend({ expectedExternalChat: expected })).status).toBe(409);
    expect(await system.message.count({ where: { threadId } })).toBe(1);
  });

  it.each(["bind", "unbind"] as const)(
    "rejects a send that already resolved the bot when settings %s it",
    async (change) => {
      const { expected, externalChat } = await bindExternalChat();
      const unbound = { externalChatId: null, externalChatRevision: null };
      if (change === "bind") await system.bot.update({ where: { id: botId }, data: unbound });
      const { response } = await system.$transaction(async (tx) => {
        await lockRows(tx, { threads: threadId });
        const [holder] = await tx.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid() AS pid`;
        const response = directSend(change === "unbind" ? { expectedExternalChat: expected } : {});
        await vi.waitFor(async () => {
          const [activity] = await system.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity WHERE ${holder!.pid} = ANY(pg_blocking_pids(pid))
            ) AS waiting`;
          expect(activity?.waiting).toBe(true);
        }, 3_000);
        await tx.bot.update({
          where: { id: botId },
          data: change === "bind" ? externalChat : unbound,
        });
        return { response };
      }, THREAD_LOCK_TRANSACTION_OPTIONS);
      expect((await response).status).toBe(409);
      expect(await system.message.count({ where: { threadId } })).toBe(0);
    },
  );

  it("rejects nontext input and holds one outstanding reply before writing another message", async () => {
    const { expected } = await bindExternalChat();
    const input = { expectedExternalChat: expected };
    for (const extra of [
      { text: "x".repeat(8_001) },
      { artifactIds: [randomUUID()] },
      { mentions: [{ kind: "bot", id: botId }] },
      { replyToMessageId: randomUUID() },
    ]) {
      expect((await directSend({ ...input, ...extra })).status).toBe(400);
    }
    expect(
      (
        await call("send", {
          botId,
          expectedThreadId: threadId,
          ...input,
          meetingTranscript: "A meeting.",
        })
      ).status,
    ).toBe(400);
    expect(await system.message.count({ where: { threadId } })).toBe(0);
    const results = await Promise.all([
      directSend({ ...input, clientNonce: randomUUID() }),
      directSend({ ...input, clientNonce: randomUUID() }),
    ]);
    expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await system.message.count({ where: { threadId, role: "user" } })).toBe(1);
    expect(await system.steeringMessage.count({ where: { message: { threadId } } })).toBe(0);
    expect((await directSend({ ...input, text: "stop" })).status).toBe(200);
    expect(await system.run.findFirst({ where: { threadId }, select: { status: true } })).toEqual({
      status: "cancelled",
    });
    expect(await system.steeringMessage.count({ where: { message: { threadId } } })).toBe(0);
  });

  it("refuses the binding in a side chat or in another member's own private thread", async () => {
    const { expected } = await bindExternalChat();
    const parent = await createThreadMessage(system, {
      threadId,
      role: "bot",
      botId,
      blocks: [{ kind: "text", text: "Start a side chat here." }],
    });
    expect(
      (
        await call("react", {
          botId,
          messageId: parent.id,
          reaction: "👍",
          clientNonce: randomUUID(),
        })
      ).status,
    ).toBe(400);
    const side = await system.thread.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        memberUserId: actor.userId,
        sideChatOfMessageId: parent.id,
      },
    });
    expect(
      (await directSend({ expectedExternalChat: expected, sideThreadId: side.id })).status,
    ).toBe(403);
    const guestId = randomUUID();
    await system.user.create({
      data: { id: guestId, name: "Visitor", email: `${guestId}@example.test` },
    });
    try {
      const { organizationId } = await system.space.findUniqueOrThrow({
        where: { id: actor.spaceId },
        select: { organizationId: true },
      });
      const createdAt = new Date();
      await system.member.create({
        data: { id: randomUUID(), organizationId, userId: guestId, role: "member", createdAt },
      });
      const response = await call(
        "send",
        { botId, text: "Another member knows the binding.", expectedExternalChat: expected },
        { ...actor, userId: guestId },
      );
      expect(response.status).toBe(403);
      expect(await system.message.count({ where: { authorUserId: guestId } })).toBe(0);
    } finally {
      await system.user.delete({ where: { id: guestId } });
    }
    expect(await system.message.count({ where: { threadId: side.id } })).toBe(0);
  });

  it.each(["rebind", "disconnect"])("removes Retry after %s", async (change) => {
    const { externalChat } = await bindExternalChat();
    const { run } = await failedReply({ externalChat });
    const before = await call("get", { botId });
    expect(await before.json()).toMatchObject({ json: { run: { id: run.id, retryable: true } } });
    await system.bot.update({
      where: { id: botId },
      data:
        change === "rebind"
          ? { externalChatRevision: { increment: 1 } }
          : { externalChatId: null, externalChatRevision: null },
    });
    const after = await call("get", { botId });
    const body = (await after.json()) as { json: { run: { id: string; retryable?: boolean } } };
    expect(body.json.run.id).toBe(run.id);
    expect(body.json.run.retryable).toBeUndefined();
    expect((await retry(run.id)).status).toBe(409);
  });

  it("keeps the original external route on retry and rejects it after rebinding", async () => {
    const { externalChat } = await bindExternalChat();
    const { message, run } = await failedReply({ externalChat });
    const first = await retry(run.id);
    expect(first.status).toBe(200);
    expect(await system.run.findUnique({ where: { retryOfRunId: run.id } })).toMatchObject({
      ...externalChat,
      sourceMessageId: message.id,
    });
    await system.bot.update({
      where: { id: botId },
      data: { externalChatRevision: { increment: 1 } },
    });
    expect((await retry(run.id)).status).toBe(409);
    expect(await system.run.count({ where: { retryOfRunId: run.id } })).toBe(1);
  });

  it("refuses to retry an ordinary reply with a newly bound external chat", async () => {
    await bindExternalChat();
    const { run } = await failedReply();
    expect((await retry(run.id)).status).toBe(409);
    expect(await system.run.count({ where: { retryOfRunId: run.id } })).toBe(0);
  });

  it("rejects adding a bound bot to a group and sending to an existing bound group", async () => {
    await bindExternalChat();
    await expect(useGroupThread()).rejects.toMatchObject({ code: "CONFLICT" });
    await system.bot.update({
      where: { id: botId },
      data: { externalChatId: null, externalChatRevision: null },
    });
    const groupId = await useGroupThread();
    await bindExternalChat();
    const groupThread = await system.thread.findFirstOrThrow({ where: { groupId } });
    const response = await call("send", { groupId, text: "Talk to the group." });
    expect(response.status).toBe(409);
    expect(await system.message.count({ where: { threadId: groupThread.id, role: "user" } })).toBe(
      0,
    );
  });

  it("pins the route when the queue uses Prisma without a reserved run id", async () => {
    const { externalChat } = await bindExternalChat();
    const { run } = await system.$transaction(async (tx) => {
      const text = "Is there a reply?";
      const source = await createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        authorUserId: actor.userId,
        blocks: [{ kind: "text", text }],
      });
      return queueChatTurn(system, tx, {
        ...actor,
        botId,
        threadId,
        reservedRunId: null,
        messageId: source.id,
        prompt: text,
        payload: { messageId: source.id },
        externalChat,
      });
    });
    expect(await system.run.findUnique({ where: { id: run.id } })).toMatchObject(externalChat);
  });

  it("includes retry eligibility when the chat is opened after the failure", async () => {
    const { run } = await failedReply();
    const response = await call("get", { botId });
    expect(await response.json()).toMatchObject({
      json: { run: { id: run.id, retryable: true } },
    });
  });

  it.each(["before", "after"])(
    "keeps a reply retryable when a peer update is saved %s failure",
    async (timing) => {
      const { run } = await failedReply({ hasSavedPeerUpdate: timing === "before" });
      if (timing === "after") await savePeerUpdate();

      const response = await call("get", { botId });
      expect(await response.json()).toMatchObject({
        json: { run: { id: run.id, retryable: true } },
      });
      expect((await retry(run.id)).status).toBe(200);
    },
  );

  it("drops retry eligibility when someone sends a newer group message", async () => {
    const groupId = await useGroupThread();
    const { run } = await failedReply();
    const before = await call("get", { groupId });
    expect(await before.json()).toMatchObject({ json: { run: { id: run.id, retryable: true } } });
    await createThreadMessage(system, {
      threadId,
      role: "user",
      authorUserId: actor.userId,
      blocks: [{ kind: "text", text: "Next topic." }],
    });
    const response = await call("get", { groupId });
    const body = (await response.json()) as { json: { run: { id: string; retryable?: boolean } } };
    expect(body.json.run.id).toBe(run.id);
    expect(body.json.run.retryable).toBeUndefined();
  });

  it("drops retry eligibility while the failed group member is busy", async () => {
    const groupId = await useGroupThread();
    const { run } = await failedReply();
    const work = { spaceId: actor.spaceId, botId, threadId, userId: actor.userId };

    await system.run.create({
      data: {
        ...work,
        prompt: "Run a check.",
        status: "running",
        trigger: "routine",
      },
    });
    const response = await call("get", { groupId });
    const body = (await response.json()) as { json: { run: { id: string; retryable?: boolean } } };
    expect(body.json.run.id).toBe(run.id);
    expect(body.json.run.retryable).toBeUndefined();
  });

  it.each([
    ["the run has no source message", { hasSource: false }],
    ["the sender followed up before the failure", { hasFollowUp: true }],
  ] as const)("omits retry eligibility when %s", async (_, options) => {
    const { run } = await failedReply(options);
    const response = await call("get", { botId });
    const body = (await response.json()) as { json: { run: { id: string; retryable?: boolean } } };
    expect(body.json.run.id).toBe(run.id);
    expect(body.json.run.retryable).toBeUndefined();
  });

  it("queues the failed reply again from its original message", async () => {
    const { message, run } = await failedReply();

    const first = await retry(run.id);
    expect(first.status).toBe(200);
    const { runId } = first.body.json as { runId: string };
    const queued = await system.run.findUniqueOrThrow({
      where: { id: runId },
      omit: { prompt: false },
    });
    expect(queued).toMatchObject({
      status: "queued",
      trigger: "user",
      sourceMessageId: message.id,
      retryOfRunId: run.id,
      userId: actor.userId,
      modelProvider: "openrouter",
      modelId: "openai/gpt-4o",
      modelPinned: true,
    });
    expect(queued.taskId).not.toBe(run.taskId);
    await expect(
      system.run.findUniqueOrThrow({ where: { taskId: run.taskId } }),
    ).resolves.toMatchObject({ id: run.id, status: "failed" });
    expect(queued.prompt).toBe("Summarize the open tickets.");
    expect((await system.message.findUniqueOrThrow({ where: { id: message.id } })).runId).toBe(
      runId,
    );
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("wakes the same queued retry again if a request is repeated", async () => {
    const { run } = await failedReply();
    await retry(run.id);
    await retry(run.id);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls[1]).toEqual(enqueue.mock.calls[0]);
  });

  it("persists one thread refresh signal when the retry is queued", async () => {
    const { run } = await failedReply();
    const receipt = await retry(run.id);
    const { runId } = receipt.body.json as { runId: string };
    await retry(run.id);
    expect(await system.event.findMany({ where: { threadId, type: "thread.meta" } })).toMatchObject(
      [{ runId, payload: { retryQueued: true } }],
    );
  });

  it("returns the existing receipt if teaching starts after the retry was queued", async () => {
    const { run } = await failedReply();
    const receipt = await retry(run.id);
    expect(receipt.status).toBe(200);
    await system.taughtSkill.create({
      data: {
        spaceId: actor.spaceId,
        botId,
        userId: actor.userId,
        goal: "Use the test inbox",
        status: "recording",
      },
    });
    expect(await retry(run.id)).toEqual(receipt);
  });

  it("returns the same retry to concurrent requests", async () => {
    const { run } = await failedReply();
    const pending: Promise<Awaited<ReturnType<typeof retry>>>[] = [];
    // Both requests must reach the thread lock before either can create the retry.
    await system.$transaction(async (tx) => {
      await lockRows(tx, { threads: threadId });
      const [holder] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid() AS pid`;
      pending.push(retry(run.id), retry(run.id));
      await vi.waitFor(
        async () => {
          const [waiting] = await system.$queryRaw<Array<{ count: number }>>`
          WITH RECURSIVE blocked(pid) AS (
            SELECT ${holder!.pid}::int
            UNION
            SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
          )
          SELECT count(*)::int - 1 AS count FROM blocked
        `;
          expect(waiting?.count).toBe(2);
        },
        { timeout: 5_000 },
      );
    });
    const results = await Promise.all(pending);
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    expect(results[0]?.body).toEqual(results[1]?.body);
  });

  it("refuses a failure the worker did not mark as safe to retry", async () => {
    const { run } = await failedReply({ retryable: false });
    expect((await retry(run.id)).status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses once a newer user message arrives", async () => {
    const { run } = await failedReply();
    await createThreadMessage(system, {
      threadId,
      role: "user",
      authorUserId: actor.userId,
      blocks: [{ kind: "text", text: "Never mind." }],
    });
    expect((await retry(run.id)).status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses to wake an existing retry that was cancelled", async () => {
    const { run } = await failedReply();
    const receipt = await retry(run.id);
    const { runId } = receipt.body.json as { runId: string };
    await system.run.update({ where: { id: runId }, data: { status: "cancelled" } });
    expect((await retry(run.id)).status).toBe(409);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("refuses to retry a routine from the chat banner", async () => {
    const routine = await failedReply({ trigger: "routine" });
    expect((await retry(routine.run.id)).status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each(["running", "waiting_input"])(
    "refuses while the bot has other work %s",
    async (status) => {
      const { run } = await failedReply();
      const work = { spaceId: actor.spaceId, botId, threadId, userId: actor.userId };
      await system.run.create({
        data: { ...work, prompt: "work", status, trigger: "routine" },
      });
      expect((await retry(run.id)).status).toBe(409);
      expect(enqueue).not.toHaveBeenCalled();
    },
  );
});
