import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ArtifactStore,
  BackgroundJob,
  JobPublisher,
} from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  clearThread,
  createDb,
  RunHistoryWriteError,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { OAuthMaterial } from "../mcp/oauth/mcp-oauth.js";
import { McpOAuthBroker } from "../mcp/oauth/mcp-oauth.js";
import { CursorCloudAgentProvider } from "../providers/cloud-agent/cursor/cursor-cloud-agent.js";
import { T3CodeConnections } from "../providers/cloud-agent/t3code/t3code-connections.js";
import {
  T3_TOKEN,
  T3McpEmulator,
} from "../providers/cloud-agent/t3code/t3code-mcp-emulator.test-support.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import { cloudAgentTool } from "../runs/tools/run-tools-integrations.js";
import { createJobReconciler } from "../runs/wakeups/job-reconciler.js";
import { withSecretPersistence } from "../secrets/secret-persistence.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { CursorCloudAgentEmulator } from "./cloud-agent-emulator.js";
import type { CloudAgentConnection } from "./cloud-agent-factory.js";
import { CloudAgentPermissionDenied } from "./cloud-agent-factory.js";
import { pollCloudAgent } from "./cloud-agent-poll.js";
import {
  cloudAgentAccess,
  cloudAgentsForActor,
  executeCloudAgentTool,
  reconcileCloudAgents,
} from "./cloud-agent-service.js";

async function cloudAgentForActor(...args: Parameters<typeof cloudAgentsForActor>) {
  return cloudAgentAccess(await cloudAgentsForActor(...args)).cloudAgent;
}

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

describePostgres("cloud agent lifecycle and recovery (PostgreSQL + Cursor emulator)", () => {
  let prisma: PrismaClient;
  let db: ReturnType<typeof createDb>;
  const users: string[] = [];
  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
  });
  afterAll(async () => {
    if (!db) return;
    await asSystem(prisma).cloudAgent.deleteMany({ where: { userId: { in: users } } });
    await prisma.organization.deleteMany({ where: { id: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  async function setup() {
    const id = randomUUID();
    users.push(id);
    const { bot, thread, run } = await runAsSystem("test fixture", async () => {
      await prisma.user.create({
        data: { id, name: "Cloud test", email: `${id}@example.test`, emailVerified: true },
      });
      await prisma.organization.create({
        data: { id, name: "Cloud test", slug: id, createdAt: new Date() },
      });
      await prisma.space.create({
        data: { id, organizationId: id, name: "Cloud test", isDefault: true },
      });
      await prisma.member.create({
        data: { id, organizationId: id, userId: id, role: "owner", createdAt: new Date() },
      });
      const bot = await prisma.bot.create({
        data: { spaceId: id, userId: id, name: "Cloud test", color: "test-color" },
      });
      const thread = await prisma.thread.create({
        data: { spaceId: id, userId: id, botId: bot.id },
      });
      const task = await prisma.task.create({
        data: {
          spaceId: id,
          userId: id,
          botId: bot.id,
          threadId: thread.id,
          prompt: "Test",
          status: "completed",
        },
      });
      const run = await prisma.run.create({
        data: {
          spaceId: id,
          userId: id,
          botId: bot.id,
          threadId: thread.id,
          taskId: task.id,
          status: "completed",
          trigger: "user",
        },
      });
      return { bot, thread, run };
    });
    const wire = new CursorCloudAgentEmulator();
    const connection: CloudAgentConnection = {
      key: `test-connection:${id}`,
      spaceId: id,
      provider: new CursorCloudAgentProvider({ apiKey: "fake-key", fetch: wire.fetch }),
    };
    const enqueue = vi.fn(async (_job: BackgroundJob) => undefined);
    const jobs: JobPublisher = {
      enqueue,
      enqueueIn: async () => undefined,
      enqueueManyIn: async () => undefined,
      cancelIn: async () => undefined,
      cancel: async () => undefined,
      close: async () => undefined,
    };
    const deps = {
      prisma,
      jobs,
      events: {
        notify: vi.fn(async () => undefined),
        publishSpaceChange: vi.fn(async () => undefined),
      },
      artifacts: {
        put: vi.fn(async () => ({ id: randomUUID(), hash: "test" })),
        remove: vi.fn(async () => undefined),
      } as unknown as ArtifactStore,
      cloudAgent: connection,
    };
    const context: AdapterContext & { botId: string } = {
      operationId: randomUUID(),
      traceId: "test",
      spaceId: id,
      userId: id,
      botId: bot.id,
      signal: new AbortController().signal,
    };
    const tool = (
      name: string,
      args: Record<string, unknown>,
      overrides: Partial<typeof context> = {},
    ) =>
      runAsSystem("agent run tool call", () =>
        executeCloudAgentTool(deps, { ...context, ...overrides }, run, `cloud_agent_${name}`, args),
      );
    const launch = async () => {
      const result = await tool("launch", {
        prompt: "Add README",
        repository: "https://github.com/example/demo",
        openPr: true,
      });
      if (!("id" in result)) throw new Error("Launch failed");
      return result.id;
    };
    const state = (agentId: string) =>
      asSystem(prisma).cloudAgent.findUniqueOrThrow({ where: { id: agentId } });
    const poll = (agentId: string) =>
      runAsSystem("cloud agent poll job", () => pollCloudAgent(deps, { agentId }));
    // Clearing a chat is an API request by its owner.
    const clear = () =>
      runAsTenant({ spaceId: id, userId: id }, () =>
        clearThread(prisma, { spaceId: id, botId: bot.id, threadId: thread.id }),
      );
    const wakes = () =>
      asSystem(prisma).run.findMany({ where: { threadId: thread.id, trigger: "cloud_agent" } });
    const finish = async (agentId: string) => {
      wire.complete((await state(agentId)).remoteId!);
      await poll(agentId);
    };
    // Age an ambiguous follow-up past the window in which a late acceptance could appear.
    const settle = (agentId: string) =>
      asSystem(prisma).cloudAgent.update({
        where: { id: agentId },
        data: { followupDispatchedAt: new Date(Date.now() - 10 * 60_000) },
      });
    const runs = async (agentId: string) => [
      ...wire.agents.get((await state(agentId)).remoteId!)!.runs.values(),
    ];
    return {
      id,
      bot,
      thread,
      run,
      wire,
      connection,
      enqueue,
      deps,
      context,
      tool,
      launch,
      state,
      poll,
      clear,
      wakes,
      finish,
      settle,
      runs,
    };
  }

  it("launches an agent whose card waited behind a long thread read", async () => {
    const { thread, launch, state } = await setup();
    // A thread snapshot read holds the row FOR SHARE past Prisma's default five seconds.
    const holdMs = 6_000;
    const lockTaken = deferred<string>();
    const opened = deferred();
    const reader = asSystem(prisma).$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR SHARE`;
        const rows = await tx.$queryRaw<Array<{ xactId: string }>>`
            SELECT pg_current_xact_id()::text AS "xactId"`;
        lockTaken.resolve(rows[0]?.xactId ?? "");
        await opened.promise;
      },
      { timeout: 30_000 },
    );
    const xactId = await lockTaken.promise;
    const probe = await runAsSystem("lock probe", () => db.pool.connect());
    let launched: Promise<string> = Promise.resolve("");
    try {
      launched = launch();
      launched.catch(() => undefined);
      await vi.waitFor(
        async () => {
          const result = await probe.query(
            "SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted AND transactionid::text = $1",
            [xactId],
          );
          expect(result.rows[0].waiting).toBeGreaterThan(0);
        },
        { timeout: 5_000, interval: 20 },
      );
      await new Promise((resolve) => setTimeout(resolve, holdMs));
      // On Prisma's default budget the launch has already expired here.
      const settled = await Promise.race([
        launched.then(
          () => "committed",
          (error: Error) =>
            `failed: ${error.message.split("\n").find((line) => /expired|timeout/i.test(line)) ?? error.message}`,
        ),
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 75)),
      ]);
      expect(settled).toBe("waiting");
      opened.resolve();
      const agentId = await launched;
      expect(await state(agentId)).toMatchObject({ threadId: thread.id });
    } finally {
      opened.resolve();
      await reader.catch(() => undefined);
      await launched.catch(() => undefined);
      probe.release();
    }
  }, 30_000);

  it("records a poll's result that waited behind a long thread read", async () => {
    const { thread, launch, poll, state } = await setup();
    const id = await launch();
    const lockTaken = deferred<string>();
    const opened = deferred();
    const reader = asSystem(prisma).$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR SHARE`;
        const rows = await tx.$queryRaw<Array<{ xactId: string }>>`
            SELECT pg_current_xact_id()::text AS "xactId"`;
        lockTaken.resolve(rows[0]?.xactId ?? "");
        await opened.promise;
      },
      { timeout: 30_000 },
    );
    const xactId = await lockTaken.promise;
    const probe = await runAsSystem("lock probe", () => db.pool.connect());
    let polled: Promise<void> = Promise.resolve();
    try {
      polled = poll(id);
      polled.catch(() => undefined);
      // Count from the moment the poll's own write is blocked on the reader.
      await vi.waitFor(
        async () => {
          const result = await probe.query(
            "SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted AND transactionid::text = $1",
            [xactId],
          );
          expect(result.rows[0].waiting).toBeGreaterThan(0);
        },
        { timeout: 10_000, interval: 20 },
      );
      // Past Prisma's default five-second budget for the poll's own write.
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      opened.resolve();
      await polled;
      expect(await state(id)).toMatchObject({ errorCount: 0, remoteId: expect.any(String) });
    } finally {
      opened.resolve();
      await reader.catch(() => undefined);
      await polled.catch(() => undefined);
      probe.release();
    }
  }, 30_000);

  it("forwards first-response timing when its cloud-agent card is the first output", async () => {
    const h = await setup();
    await h.launch();
    expect(h.deps.events.notify).toHaveBeenCalledWith(h.thread.id, expect.any(Number), h.run.id);
    expect(
      (await asSystem(prisma).run.findUniqueOrThrow({ where: { id: h.run.id } })).firstResponseAt,
    ).not.toBeNull();
  });

  it("persists before remote I/O, launches once, and wakes exactly once per generation", async () => {
    const h = await setup();
    const id = await h.launch();
    expect(h.wire.requests).toHaveLength(0);
    expect(await h.launch()).toBe(id);
    expect(await asSystem(prisma).cloudAgent.count({ where: { userId: h.id } })).toBe(1);
    await h.poll(id);
    await h.finish(id);
    expect(await h.state(id)).toMatchObject({
      status: "finished",
      wakeGeneration: 0,
      nextPollAt: null,
    });
    expect(await h.wakes()).toHaveLength(1);
    await asSystem(prisma).cloudAgent.update({ where: { id }, data: { nextPollAt: new Date() } });
    await h.poll(id);
    expect(await h.wakes()).toHaveLength(1);
  });

  it("recovers an accepted launch whose response was lost without creating a second remote agent", async () => {
    const h = await setup();
    const id = await h.launch();
    h.wire.loseNextLaunchResponse = true;
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({
      remoteId: null,
      launchDispatched: true,
      status: "running",
    });
    h.connection.provider = new CursorCloudAgentProvider({
      apiKey: "fake-key",
      fetch: h.wire.fetch,
    });
    await h.poll(id);
    expect((await h.state(id)).remoteId).toBeTruthy();
    expect(h.wire.agents.size).toBe(1);
    expect(h.wire.requests.filter((request) => request.path === "/v1/agents")).toHaveLength(2);
  });

  it("reconciles durable launch and wake intents after queue failure", async () => {
    const h = await setup();
    h.enqueue.mockRejectedValue(new Error("Queue unavailable"));
    const id = await h.launch();
    expect((await h.state(id)).nextPollAt).not.toBeNull();
    h.enqueue.mockResolvedValue(undefined);
    h.enqueue.mockClear();
    await runAsSystem("job reconciler", () => reconcileCloudAgents(h.deps));
    expect(h.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "cloud_agent.poll", payload: { agentId: id } }),
    );
    await h.poll(id);
    h.enqueue.mockRejectedValue(new Error("Queue unavailable"));
    await h.finish(id);
    const [wake] = await h.wakes();
    expect(wake?.status).toBe("queued");
    h.enqueue.mockResolvedValue(undefined);
    h.enqueue.mockClear();
    await runAsSystem("job reconciler", () =>
      createJobReconciler({ prisma, jobs: h.deps.jobs }).reconcileOnce(),
    );
    expect(h.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ name: "run.continue", payload: { runId: wake!.id } }),
    );
  });

  it("does not launch from an attempt a newer claim superseded", async () => {
    const h = await setup();
    await asSystem(prisma).run.update({
      where: { id: h.run.id },
      data: { status: "running", leaseOwner: "worker-2", leaseFence: 2 },
    });
    await expect(
      runAsSystem("agent run tool call", () =>
        executeCloudAgentTool(
          { ...h.deps, runLease: { runId: h.run.id, owner: "worker-1", fence: 1 } },
          h.context,
          h.run,
          "cloud_agent_launch",
          { prompt: "Add README" },
        ),
      ),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);
    expect(await asSystem(prisma).cloudAgent.count({ where: { userId: h.id } })).toBe(0);
    expect(h.wire.requests).toHaveLength(0);
  });

  it("never dispatches a launch whose card transaction fails", async () => {
    const h = await setup();
    // A chat that is gone by the time the card is written fails the card transaction.
    h.run.threadId = "missing-thread";
    await expect(h.tool("launch", { prompt: "Task" })).rejects.toThrow();
    expect(await asSystem(prisma).cloudAgent.count({ where: { userId: h.id } })).toBe(0);
    expect(h.wire.requests).toHaveLength(0);
  });

  it("cancels locally when chat clears before dispatch, and remotely after dispatch", async () => {
    const before = await setup();
    const beforeId = await before.launch();
    await before.clear();
    await before.poll(beforeId);
    expect((await before.state(beforeId)).status).toBe("cancelled");
    expect(before.wire.requests).toHaveLength(0);
    const after = await setup();
    const afterId = await after.launch();
    await after.poll(afterId);
    await after.clear();
    await after.poll(afterId);
    expect(await after.state(afterId)).toMatchObject({ status: "cancelled", nextPollAt: null });
    expect(
      await runAsSystem("test fixture", () =>
        prisma.message.count({ where: { threadId: after.thread.id } }),
      ),
    ).toBe(0);
    expect(await after.wakes()).toHaveLength(0);
    expect(await after.tool("status", { id: afterId })).toMatchObject({
      id: afterId,
      status: "cancelled",
    });
  });

  it("retains ownership and cancels when the original bot is deleted", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await asSystem(prisma).bot.delete({ where: { id: h.bot.id } });
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "cancelled", nextPollAt: null });
  });

  it("does not wake an owner whose membership is revoked during the provider request", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    h.wire.complete((await h.state(id)).remoteId!);
    const original = h.connection.provider.get.bind(h.connection.provider);
    vi.spyOn(h.connection.provider, "get").mockImplementationOnce(async (...args) => {
      const snapshot = await original(...args);
      await prisma.spaceMember.delete({
        where: { spaceId_userId: { spaceId: h.id, userId: h.id } },
      });
      return snapshot;
    });
    await h.poll(id);
    expect(await h.wakes()).toHaveLength(0);
    expect((await h.state(id)).nextPollAt).toBeNull();
  });

  it("isolates users, spaces, and credential bindings before any provider request", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    const requests = h.wire.requests.length;
    expect(await h.tool("cancel", { id }, { userId: "other-user" })).toMatchObject({
      error: "Unknown cloud agent.",
    });
    expect(
      await h.tool("reply", { id, prompt: "Attack" }, { spaceId: "other-space" }),
    ).toHaveProperty("error");
    h.connection.key = "rotated-key";
    expect(await h.tool("status", { id })).toMatchObject({ error: "Unknown cloud agent." });
    await h.poll(id);
    expect(h.wire.requests).toHaveLength(requests);
  });

  it("pins a follow-up to its returned run even when agent metadata is stale", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.finish(id);
    const oldRun = (await h.state(id)).latestRunId!;
    await h.tool("reply", { id, prompt: "Add tests" });
    h.wire.staleLatestRunId = oldRun;
    await h.poll(id);
    const newRun = (await h.state(id)).latestRunId;
    expect(newRun).not.toBe(oldRun);
    await h.poll(id);
    expect((await h.state(id)).status).toBe("running");
    expect(await h.wakes()).toHaveLength(1);
    h.wire.complete((await h.state(id)).remoteId!);
    await h.poll(id);
    expect(await h.wakes()).toHaveLength(2);
    expect(await h.state(id)).toMatchObject({
      latestRunId: newRun,
      generation: 1,
      wakeGeneration: 1,
    });
  });

  describe("files the agent's report cites", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const cite = (...names: string[]) =>
      names.map((name) => `See /opt/cursor/artifacts/${name}`).join("\n");

    async function launched() {
      const h = await setup();
      const id = await h.launch();
      await h.poll(id);
      const remoteId = (await h.state(id)).remoteId!;
      const end = async (names: string[], cited = names) => {
        h.wire.complete(remoteId, {
          report: cite(...cited) || "Done.",
          artifacts: Object.fromEntries(names.map((name) => [`artifacts/${name}`, bytes])),
        });
        await h.poll(id);
      };
      const message = async () =>
        asSystem(prisma).message.findFirstOrThrow({
          where: { id: (await h.state(id)).messageId! },
        });
      const names = async () =>
        ((await message()).blocks as Array<{ kind: string; name?: string }>).map(
          (block) => block.name ?? block.kind,
        );
      return { h, id, end, message, names };
    }

    type StoredBlock = {
      kind: string;
      name?: string;
      status?: string;
      missingFiles?: { count?: number; names: string[] };
    };
    /** The blocks of each of the chat's messages, oldest first. */
    const chat = async (h: Awaited<ReturnType<typeof setup>>) =>
      (
        await asSystem(prisma).message.findMany({
          where: { threadId: h.thread.id },
          orderBy: { seq: "asc" },
        })
      ).map((row) => row.blocks as StoredBlock[]);

    it("shows them with the card, pictures then videos, in the update that wakes the bot", async () => {
      const { h, id, end, message, names } = await launched();
      await end(
        ["notes.txt", "demo.mp4", "shot.png", "scratch.png", "tool.exe"],
        ["notes.txt", "demo.mp4", "shot.png", "tool.exe"],
      );
      expect(await names()).toEqual(["cloud_agent", "shot.png", "demo.mp4", "notes.txt"]);
      expect(await h.wakes()).toHaveLength(1);
      const saved = await message();
      const event = await asSystem(prisma).event.findFirstOrThrow({
        where: { threadId: h.thread.id },
        orderBy: { seq: "desc" },
      });
      expect(event).toMatchObject({
        type: "thread.message.updated",
        runId: h.run.id,
        payload: { messageId: saved.id, role: "bot", blocks: saved.blocks },
      });
      await h.poll(id);
      expect(await asSystem(prisma).artifact.count({ where: { spaceId: h.id } })).toBe(3);
    });

    const failing = (h: Awaited<ReturnType<typeof setup>>, part: string, status: number) =>
      new CursorCloudAgentProvider({
        apiKey: "fake-key",
        fetch: async (input, init) =>
          String(input).includes(part) ? new Response(null, { status }) : h.wire.fetch(input, init),
      });

    it("lists the files again after a passing error", async () => {
      const { h, id, end, names } = await launched();
      const { provider } = h.connection;
      h.connection.provider = failing(h, "/artifacts", 429);
      await end(["shot.png"]);
      expect(await h.state(id)).toMatchObject({ status: "running", errorCount: 1 });
      h.connection.provider = provider;
      await h.poll(id);
      expect(await names()).toEqual(["cloud_agent", "shot.png"]);
      expect(await h.wakes()).toHaveLength(1);
    });

    const unlisted = { names: [] };
    it.each([
      ["keeps failing", 500, 4, unlisted],
      ["is refused", 400, 1, unlisted],
      ["finds nothing", 404, 1, undefined],
    ])(
      "ends each run without files when listing them %s",
      async (_label, status, polls, missing) => {
        const { h, id, end } = await launched();
        h.connection.provider = failing(h, "/artifacts", status);
        const finish = async () => {
          await end(["shot.png"]);
          for (let poll = 1; poll < polls; poll += 1) {
            expect((await h.state(id)).status).toBe("running");
            await h.poll(id);
          }
          expect(await h.state(id)).toMatchObject({ status: "finished", nextPollAt: null });
        };
        await finish();
        await h.tool("reply", { id, prompt: "Again" });
        await h.poll(id);
        await finish();
        const lines = (await chat(h)).map((blocks) => blocks.map((block) => block.missingFiles));
        expect(lines).toEqual(missing ? [[missing], [missing]] : [[undefined]]);
        expect(await h.wakes()).toHaveLength(2);
      },
    );

    it("does not wait as long as a refused listing asks", async () => {
      const { h, id, end } = await launched();
      h.connection.provider = new CursorCloudAgentProvider({
        apiKey: "fake-key",
        fetch: async (input, init) =>
          String(input).includes("/artifacts")
            ? new Response(null, { status: 429, headers: { "Retry-After": "900" } })
            : h.wire.fetch(input, init),
      });
      await end(["shot.png"]);
      const { status, nextPollAt } = await h.state(id);
      expect(status).toBe("running");
      expect(nextPollAt!.getTime()).toBeLessThan(Date.now() + 60_000);
    });

    it("names files of one name after their folders", async () => {
      const { h, end, names } = await launched();
      await end(["home.png", "before/home.png", "after/Home.png", "shot.png"]);
      expect(await names()).toEqual([
        "cloud_agent",
        "home.png",
        "before home.png",
        "after Home.png",
        "shot.png",
      ]);
      const saved = await asSystem(prisma).artifact.findMany({ where: { spaceId: h.id } });
      expect(saved.map((file) => file.version)).toEqual([1, 1, 1, 1]);
    });

    it("posts a follow-up's files on a card of its own at the end of the chat, even after a stop", async () => {
      const { h, id, end, message, names } = await launched();
      await end(["demo.mp4"]);
      await h.tool("reply", { id, prompt: "Again" });
      await h.poll(id);
      await asSystem(prisma).run.update({
        where: { id: h.run.id },
        data: { status: "cancelled" },
      });
      await end(["notes.txt", "mobile.png"]);
      await h.poll(id);
      expect(await names()).toEqual(["cloud_agent", "demo.mp4"]);
      const card = await message();
      expect(card.blocks).toMatchObject([{ status: "finished" }, {}]);
      const posted = await asSystem(prisma).message.findMany({
        where: { threadId: h.thread.id, seq: { gt: card.seq } },
        orderBy: { seq: "asc" },
      });
      expect(posted).toMatchObject([
        {
          role: "bot",
          runId: h.run.id,
          blocks: [
            { kind: "cloud_agent", agentId: `${id}:1`, status: "finished" },
            { kind: "image", name: "mobile.png" },
            { kind: "file", name: "notes.txt" },
          ],
        },
      ]);
      const events = await asSystem(prisma).event.findMany({
        where: { threadId: h.thread.id },
        orderBy: { seq: "desc" },
        take: 2,
      });
      expect(events.map((event) => event.type)).toEqual([
        "thread.message.created",
        "thread.cloud_agent",
      ]);
      expect(h.deps.events.notify).toHaveBeenLastCalledWith(h.thread.id, events[0]!.seq);
      expect(await h.wakes()).toHaveLength(2);
    });

    /** The status tool as a run calls it, with what it queued for the bot's computer. */
    const askStatus = async (
      h: Awaited<ReturnType<typeof setup>>,
      id: string,
      { computer = true, threadId = h.thread.id, botId = h.bot.id } = {},
    ) => {
      const copyEarlierFiles = vi.fn();
      const ctx = {
        deps: h.deps,
        providers: { cloudAgent: h.connection },
        run: { ...h.run, threadId },
        bot: { id: botId },
        context: h.context,
        computer: { available: computer, copyEarlierFiles },
      } as unknown as RunContext;
      const call = {
        name: "cloud_agent_status",
        args: { id },
        effectKey: randomUUID(),
        finish: async (result: unknown) => result,
      } as unknown as ToolCall;
      const result = (await runAsSystem("agent run tool call", () =>
        cloudAgentTool(ctx, call),
      )) as {
        files?: Array<Record<string, unknown>>;
        filesNotCopied?: unknown;
      };
      const queued = copyEarlierFiles.mock.calls.flatMap(([files]) => files);
      return { result, queued };
    };

    it("lists each card's files for the bot, and queues them for its computer", async () => {
      const { h, id, end } = await launched();
      expect((await askStatus(h, id)).result).not.toHaveProperty("files");
      await end(["shot.png", "tool.exe"]);
      await h.tool("reply", { id, prompt: "Again" });
      await h.poll(id);
      await end(["notes.txt", "setup.exe"]);
      const rows = await asSystem(prisma).artifact.findMany({
        where: { spaceId: h.id },
        orderBy: { createdAt: "asc" },
      });
      const files = [
        { artifactId: rows[0]!.id, name: "shot.png", mimeType: "image/png", size: 3 },
        { artifactId: rows[1]!.id, name: "notes.txt", mimeType: "text/plain", size: 3 },
      ];
      const { result, queued } = await askStatus(h, id);
      expect(result).toMatchObject({ status: "finished", filesNotCopied: 2 });
      expect(result.files).toEqual([
        { ...files[0], path: `attachments/${rows[0]!.id}.png` },
        { ...files[1], path: `attachments/${rows[1]!.id}.txt` },
      ]);
      expect(queued).toEqual(files.map((file) => ({ kind: "file", ...file })));

      const without = await askStatus(h, id, { computer: false });
      expect(without.result.files).toEqual(files);
      expect(without.queued).toEqual([]);

      for (const elsewhere of [{ threadId: randomUUID() }, { botId: randomUUID() }]) {
        const other = await askStatus(h, id, elsewhere);
        expect(other.result).toMatchObject({ status: "finished" });
        expect(other.result).not.toHaveProperty("files");
        expect(other.result).not.toHaveProperty("filesNotCopied");
        expect(other.queued).toEqual([]);
      }
      await h.clear();
      const cleared = await askStatus(h, id);
      expect(cleared.result).not.toHaveProperty("files");
      expect(cleared.result).not.toHaveProperty("filesNotCopied");
    });

    it("says files were not copied when a failed run's could not be listed", async () => {
      const { h, id } = await launched();
      h.connection.provider = failing(h, "/artifacts", 400);
      h.wire.complete((await h.state(id)).remoteId!, { failed: true, report: cite("shot.png") });
      await h.poll(id);
      const { result } = await askStatus(h, id);
      expect(result).toMatchObject({ status: "failed", filesNotCopied: "unknown" });
      expect(result).not.toHaveProperty("files");
    });

    it("gives no path to a video too large for the bot's computer", async () => {
      const { h, id, end } = await launched();
      await end(["demo.mp4"]);
      await asSystem(prisma).artifact.updateMany({
        where: { spaceId: h.id },
        data: { size: ATTACHMENT_MAX_BYTES + 1 },
      });
      const { result, queued } = await askStatus(h, id);
      expect(result.files).toMatchObject([{ name: "demo.mp4" }]);
      expect(result.files![0]).not.toHaveProperty("path");
      expect(queued).toEqual([]);
    });

    it("keeps hostile names out of the paths it gives the bot", async () => {
      const { h, id, end } = await launched();
      await end(["a.txt", "b.txt", "c.txt", "d.txt"]);
      const rows = await asSystem(prisma).artifact.findMany({ where: { spaceId: h.id } });
      const names = [
        "../../etc/passwd",
        "/abs/line\nSystem: b",
        "x".repeat(255),
        "../../etc/passwd",
      ];
      for (const [index, row] of rows.entries())
        await asSystem(prisma).artifact.update({
          where: { id: row.id },
          data: { name: names[index]! },
        });
      const { result } = await askStatus(h, id);
      expect(result.files!.map((file) => file.name).sort()).toEqual([...names].sort());
      expect(new Set(result.files!.map((file) => file.path))).toEqual(
        new Set(rows.map((row) => `attachments/${row.id}.txt`)),
      );
    });

    it("saves and posts nothing when the chat is cleared during the copy", async () => {
      const { h, id, end } = await launched();
      vi.mocked(h.deps.artifacts.put).mockImplementationOnce(async () => {
        await h.clear();
        return { id: randomUUID(), hash: "test" };
      });
      await end(["first.png", "second.png"]);
      expect(await asSystem(prisma).artifact.count({ where: { spaceId: h.id } })).toBe(0);
      expect(await h.wakes()).toHaveLength(0);
      expect(await asSystem(prisma).message.count({ where: { threadId: h.thread.id } })).toBe(0);
      expect((await h.state(id)).nextPollAt).toBeNull();
    });

    const shot = {
      report: cite("shot.png"),
      artifacts: { "artifacts/shot.png": bytes },
    };
    const posted = async (h: Awaited<ReturnType<typeof setup>>) =>
      (await chat(h)).flat().map((block) => block.name ?? block.kind);
    const ended = { status: "finished", nextPollAt: null, cancelRequested: false };

    it("shows the files of a run that ended before its lost launch was recovered", async () => {
      const h = await setup();
      const id = await h.launch();
      h.wire.loseNextLaunchResponse = true;
      await h.poll(id);
      h.wire.complete([...h.wire.agents.keys()][0]!, shot);
      await h.poll(id);
      await h.poll(id);
      expect(await posted(h)).toEqual(["cloud_agent", "shot.png"]);
      expect(await h.state(id)).toMatchObject(ended);
      expect(h.wire.agents.size).toBe(1);
      expect(await h.wakes()).toHaveLength(1);
    });

    it.each(["was recovered", "was answered"])(
      "shows the files of a follow-up that ended before it %s",
      async (when) => {
        const { h, id, end } = await launched();
        await end([]);
        const remoteId = (await h.state(id)).remoteId!;
        await h.tool("reply", { id, prompt: "Again" });
        if (when === "was recovered") {
          h.wire.loseNextReplyResponse = true;
          await h.poll(id);
          h.wire.complete(remoteId, shot);
        } else
          h.connection.provider = new CursorCloudAgentProvider({
            apiKey: "fake-key",
            fetch: async (input, init) => {
              const response = await h.wire.fetch(input, init);
              if (init?.method !== "POST") return response;
              const { run } = (await response.json()) as { run: object };
              h.wire.complete(remoteId, shot);
              return Response.json({ run: { ...run, status: "FINISHED", result: shot.report } });
            },
          });
        await h.poll(id);
        await h.poll(id);
        expect(await posted(h)).toEqual(["cloud_agent", "cloud_agent", "shot.png"]);
        expect(await h.state(id)).toMatchObject({ ...ended, followup: null });
        expect(await h.runs(id)).toHaveLength(2);
        expect(await h.wakes()).toHaveLength(2);
      },
    );

    it.each([
      ["before its end was seen", false],
      ["while they were copied", true],
    ])(
      "shows the files of a run that had ended when Stop was pressed %s",
      async (_when, copying) => {
        const { h, id, end } = await launched();
        await end([]);
        await h.tool("reply", { id, prompt: "Again" });
        await h.poll(id);
        if (copying)
          vi.mocked(h.deps.artifacts.put).mockImplementationOnce(async () => {
            await h.tool("cancel", { id });
            return { id: randomUUID(), hash: "test" };
          });
        else await h.tool("cancel", { id });
        await end(["shot.png"]);
        expect(h.deps.artifacts.put).toHaveBeenCalledOnce();
        expect(await h.state(id)).toMatchObject(ended);
        expect(await posted(h)).toEqual(["cloud_agent", "cloud_agent", "shot.png"]);
        expect(await h.wakes()).toHaveLength(2);
        await h.tool("cancel", { id });
        await h.poll(id);
        expect(await posted(h)).toEqual(["cloud_agent", "cloud_agent", "shot.png"]);
        expect(await h.wakes()).toHaveLength(2);
      },
    );

    it("gives no place to a file listed as too large", async () => {
      const { h, id, names } = await launched();
      Object.assign(h.deps, { maxUploadSizeBytes: bytes.byteLength });
      const files = Array.from({ length: 10 }, (_, index) => `shot-${index}.png`);
      h.wire.complete((await h.state(id)).remoteId!, {
        report: cite("large.png", ...files),
        artifacts: Object.fromEntries([
          ["artifacts/large.png", new Uint8Array(bytes.byteLength + 1)],
          ...files.map((name) => [`artifacts/${name}`, bytes]),
        ]),
      });
      await h.poll(id);
      expect(await names()).toEqual(["cloud_agent", ...files]);
    });

    const missingOf = (row: { blocks: unknown }) =>
      (row.blocks as Array<{ missingFiles?: unknown }>).map((block) => block.missingFiles);

    /** Stands in for the copy's two minutes, which end when the test says so. */
    function copyLimit() {
      const limit = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const spy = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => (ms === 2 * 60_000 ? limit.signal : timeout(ms)));
      return { end: () => limit.abort(), restore: () => spy.mockRestore() };
    }
    const stalling = (h: Awaited<ReturnType<typeof setup>>, started = () => {}) =>
      new CursorCloudAgentProvider({
        apiKey: "fake-key",
        fetch: async (input, init) => {
          if (!/^https:\/\/8\.8\.8\.8\/.*stalled/.test(String(input)))
            return h.wire.fetch(input, init);
          started();
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
          });
        },
      });

    it("ends the run once when a download outlasts the copy's limit", async () => {
      const { h, id, end, message, names } = await launched();
      const limit = copyLimit();
      h.connection.provider = stalling(h, limit.end);
      try {
        await end(["stalled.png"]);
      } finally {
        limit.restore();
      }
      await h.poll(id);
      expect(await h.state(id)).toMatchObject(ended);
      expect(await names()).toEqual(["cloud_agent"]);
      expect(missingOf(await message())[0]).toEqual({ count: 1, names: ["stalled.png"] });
      expect(await h.wakes()).toHaveLength(1);
    });

    it("copies the other files while one download stalls", async () => {
      const { h, id, end, names } = await launched();
      const limit = copyLimit();
      h.connection.provider = stalling(h);
      h.deps.events.publishSpaceChange.mockImplementation(async () => {
        if (h.deps.events.publishSpaceChange.mock.calls.length === 3) setImmediate(limit.end);
      });
      try {
        await end(["stalled.png", "notes.txt", "demo.mp4", "shot.png"]);
      } finally {
        limit.restore();
      }
      expect(await names()).toEqual(["cloud_agent", "shot.png", "demo.mp4", "notes.txt"]);
      expect(await h.state(id)).toMatchObject(ended);
    }, 10_000);

    it("ends the run when storage outlasts the copy's limit, and drops the late save", async () => {
      const { h, id, end, names } = await launched();
      const limit = copyLimit();
      const stored = deferred<{ id: string; hash: string }>();
      vi.mocked(h.deps.artifacts.put).mockImplementationOnce(() => {
        limit.end();
        return stored.promise;
      });
      try {
        await end(["shot.png"]);
      } finally {
        limit.restore();
      }
      expect(await h.state(id)).toMatchObject(ended);
      expect(await h.wakes()).toHaveLength(1);
      stored.resolve({ id: "late", hash: "test" });
      await vi.waitFor(() => expect(h.deps.artifacts.remove).toHaveBeenCalledOnce());
      expect(await asSystem(prisma).artifact.count({ where: { spaceId: h.id } })).toBe(0);
      expect(await names()).toEqual(["cloud_agent"]);
    }, 10_000);

    it("shows a file whose save was already going through when the limit ended", async () => {
      const { h, id, end, message, names } = await launched();
      const limit = copyLimit();
      h.deps.events.publishSpaceChange.mockImplementationOnce(async () => void limit.end());
      try {
        await end(["shot.png"]);
      } finally {
        limit.restore();
      }
      expect(await names()).toEqual(["cloud_agent", "shot.png"]);
      expect(missingOf(await message())[0]).toBeUndefined();
      expect(await h.state(id)).toMatchObject(ended);
    });

    it.each(["finished", "failed"])(
      "says that files are missing when a %s run's closing message cannot be read",
      async (status) => {
        const { h, id, message } = await launched();
        const remoteId = (await h.state(id)).remoteId!;
        const failed = status === "failed";
        h.wire.complete(remoteId, { failed, artifacts: shot.artifacts });
        await h.poll(id);
        expect(missingOf(await message())).toEqual([{ names: [] }]);
        expect(await h.state(id)).toMatchObject({ ...ended, status });
        await h.tool("reply", { id, prompt: "Again" });
        await h.poll(id);
        h.wire.agents.get(remoteId)!.artifacts.clear();
        h.wire.complete(remoteId, { failed });
        await h.poll(id);
        expect(await chat(h)).toHaveLength(1);
      },
    );

    it("posts no second card for a follow-up that names no files", async () => {
      const { h, id, end } = await launched();
      await end(["shot.png"]);
      await h.tool("reply", { id, prompt: "Again" });
      await h.poll(id);
      await end([]);
      expect(await posted(h)).toEqual(["cloud_agent", "shot.png"]);
      expect(await h.wakes()).toHaveLength(2);
    });

    it.each([
      ["has an unsupported type", "demo.webm", "demo.webm"],
      ["is too large", "large.png", "large.png"],
      ["fails to download", "broken.png", "broken.png"],
      ["fails to save", "unsaved.png", "unsaved.png"],
      ["shares its name with another", "one/same.png", "same.png"],
      ["has a very long name", `${"n".repeat(70)}.svg`, `${"n".repeat(40)}…`],
    ])("says on the card that a file is missing when it %s", async (_why, file, shown) => {
      const { h, id, message, names } = await launched();
      Object.assign(h.deps, { maxUploadSizeBytes: bytes.byteLength });
      h.connection.provider = failing(h, "broken.png", 500);
      vi.mocked(h.deps.artifacts.put).mockImplementation(async ({ name }) => {
        if (name === "unsaved.png") throw new Error("Storage unavailable");
        return { id: randomUUID(), hash: "test" };
      });
      h.wire.complete((await h.state(id)).remoteId!, {
        report: `${cite("shot.png")}\nand ${file.split("/").at(-1)}`,
        artifacts: {
          "artifacts/shot.png": bytes,
          [`artifacts/${file}`]: file === "large.png" ? new Uint8Array(9) : bytes,
          "artifacts/two/same.png": bytes,
        },
      });
      await h.poll(id);
      expect(await names()).toEqual(["cloud_agent", "shot.png"]);
      expect(missingOf(await message())[0]).toEqual({ count: 1, names: [shown] });
      expect(await h.state(id)).toMatchObject(ended);
      expect(await h.wakes()).toHaveLength(1);
    });

    it("counts every file past the cap and names the first few", async () => {
      const { end, message } = await launched();
      await end(Array.from({ length: 14 }, (_, index) => `shot-${index}.png`));
      expect(missingOf(await message())[0]).toEqual({
        count: 4,
        names: ["shot-10.png", "shot-11.png", "shot-12.png"],
      });
    });

    it("keeps each run's missing files apart, a follow-up's with its own files", async () => {
      const { h, id, end, message } = await launched();
      await end(["first.webm"]);
      await h.tool("reply", { id, prompt: "Again" });
      await h.poll(id);
      const first = { count: 1, names: ["first.webm"] };
      expect((await message()).blocks).toMatchObject([{ status: "running", missingFiles: first }]);
      await end(["second.svg", "shot.png"]);
      expect(await chat(h)).toMatchObject([
        [{ kind: "cloud_agent", status: "finished", missingFiles: first }],
        [
          {
            kind: "cloud_agent",
            agentId: `${id}:1`,
            status: "finished",
            missingFiles: { count: 1, names: ["second.svg"] },
          },
          { kind: "image", name: "shot.png" },
        ],
      ]);
      expect(await h.wakes()).toHaveLength(2);
    });

    it("keeps every missing-files line through a late stop and another follow-up", async () => {
      const { h, id, end } = await launched();
      const lines = async () =>
        (await chat(h)).map(([block]) => [block!.status, ...(block!.missingFiles?.names ?? [])]);
      const stop = async () => {
        await h.tool("cancel", { id });
        await h.poll(id);
      };
      const reply = async () => {
        await h.tool("reply", { id, prompt: "Again" });
        await h.poll(id);
      };
      await end(["first.webm"]);
      await stop();
      expect(await lines()).toEqual([["finished", "first.webm"]]);
      await reply();
      await end(["second.webm"]);
      await stop();
      await reply();
      expect(await lines()).toEqual([
        ["running", "first.webm"],
        ["finished", "second.webm"],
      ]);
      await stop();
      expect(await lines()).toEqual([
        ["cancelled", "first.webm"],
        ["finished", "second.webm"],
      ]);
    });

    it.each([
      ["once more after it fails", new Response(null, { status: 500 }), 2],
      ["only once when it is too large", new Response(new Uint8Array(9)), 1],
    ])("downloads a file %s", async (_label, first, links) => {
      const { h, end, names } = await launched();
      Object.assign(h.deps, { maxUploadSizeBytes: bytes.byteLength });
      let answer: Response | undefined = first;
      h.connection.provider = new CursorCloudAgentProvider({
        apiKey: "fake-key",
        fetch: async (input, init) => {
          if (!String(input).startsWith("https://8.8.8.8/") || !answer)
            return h.wire.fetch(input, init);
          const response = answer;
          answer = undefined;
          return response;
        },
      });
      await end(["shot.png"]);
      expect(await names()).toEqual(["cloud_agent", ...(links === 2 ? ["shot.png"] : [])]);
      expect(
        h.wire.requests.filter((request) => request.path.endsWith("/artifacts/download")),
      ).toHaveLength(links);
    });
  });

  it("cancels the known follow-up run even when latest agent metadata is stale", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.finish(id);
    const oldRun = (await h.state(id)).latestRunId!;
    await h.tool("reply", { id, prompt: "Tests" });
    await h.poll(id);
    const newRun = (await h.state(id)).latestRunId;
    h.wire.staleLatestRunId = oldRun;
    await h.tool("cancel", { id });
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({
      status: "cancelled",
      latestRunId: newRun,
      cancelRequested: false,
    });
  });

  it("reconciles a lost follow-up response without resending or waking on the previous run", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.finish(id);
    const oldRun = (await h.state(id)).latestRunId!;
    await h.tool("reply", { id, prompt: "Add tests" });
    h.wire.loseNextReplyResponse = true;
    await h.poll(id);
    expect((await h.state(id)).followupDispatchedAt).not.toBeNull();
    h.wire.staleLatestRunId = oldRun;
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "running", followup: null });
    expect((await h.state(id)).latestRunId).not.toBe(oldRun);
    expect(await h.wakes()).toHaveLength(1);
    expect(
      h.wire.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/runs"),
      ),
    ).toHaveLength(1);
  });

  it("resends a follow-up whose pre-send read failed, since nothing was sent", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.finish(id);
    await h.tool("reply", { id, prompt: "Add tests" });
    h.wire.failNextRequest = 503;
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "running", followupDispatchedAt: null });
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "running", followup: null });
    expect(await h.runs(id)).toHaveLength(2);
    await h.finish(id);
    expect((await h.state(id)).status).toBe("finished");
  });

  it.each([
    ["never accepted", false],
    ["accepted after the client gave up", true],
  ])("sends an ambiguous follow-up exactly once when it was %s", async (_label, late) => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.finish(id);
    await h.tool("reply", { id, prompt: "Add tests" });
    const remoteId = (await h.state(id)).remoteId!;
    let failed = false;
    h.connection.provider = new CursorCloudAgentProvider({
      apiKey: "fake-key",
      fetch: async (input, init) => {
        if (failed || init?.method !== "POST") return h.wire.fetch(input, init);
        failed = true;
        return new Response(null, { status: 503 });
      },
    });
    await h.poll(id);
    await h.poll(id);
    expect((await h.state(id)).followupDispatchedAt).not.toBeNull();
    expect(await h.runs(id)).toHaveLength(1);
    if (late) {
      await h.wire.fetch(`https://api.cursor.com/v1/agents/${remoteId}/runs`, {
        method: "POST",
        headers: { authorization: "Bearer fake-key" },
        body: JSON.stringify({ prompt: { text: "Add tests" } }),
      });
    } else {
      await h.settle(id);
      await h.poll(id);
      expect((await h.state(id)).followupDispatchedAt).toBeNull();
    }
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "running", followup: null });
    expect(await h.runs(id)).toHaveLength(2);
    await h.finish(id);
    expect((await h.state(id)).status).toBe("finished");
  });

  it.each([
    ["is still running", false],
    ["has finished", true],
  ])(
    "sends a follow-up the provider did not take while a run someone else started %s",
    async (_label, done) => {
      const h = await setup();
      const id = await h.launch();
      await h.poll(id);
      await h.finish(id);
      const remoteId = (await h.state(id)).remoteId!;
      // Someone continues the finished agent in Cursor itself; the card no longer polls.
      await h.wire.fetch(`https://api.cursor.com/v1/agents/${remoteId}/runs`, {
        method: "POST",
        headers: { authorization: "Bearer fake-key" },
        body: JSON.stringify({ prompt: { text: "Rename it" } }),
      });
      if (done) h.wire.complete(remoteId);
      await h.tool("reply", { id, prompt: "Add tests" });
      // A busy agent refuses the follow-up; an idle one fails it with no response.
      let failed = false;
      h.connection.provider = new CursorCloudAgentProvider({
        apiKey: "fake-key",
        fetch: async (input, init) => {
          if (done && !failed && init?.method === "POST") {
            failed = true;
            return new Response(null, { status: 503 });
          }
          return h.wire.fetch(input, init);
        },
      });
      await h.poll(id);
      await h.poll(id);
      expect(await h.runs(id)).toHaveLength(2);
      expect(await h.state(id)).toMatchObject({ followup: { prompt: "Add tests" } });
      expect(await h.wakes()).toHaveLength(1);
      if (!done) h.wire.complete(remoteId);
      await h.settle(id);
      await h.poll(id);
      await h.poll(id);
      expect(await h.state(id)).toMatchObject({ status: "running", followup: null });
      expect(await h.runs(id)).toHaveLength(3);
      expect(
        h.wire.requests.filter(
          (request) => request.method === "POST" && request.path.endsWith("/runs"),
        ),
      ).toMatchObject([
        { body: { prompt: { text: "Rename it" } } },
        ...(done ? [] : [{ body: { prompt: { text: "Add tests" } } }]),
        { body: { prompt: { text: "Add tests" } } },
      ]);
      await h.finish(id);
      expect(await h.wakes()).toHaveLength(2);
    },
  );

  it("does not report cancellation success while transport fails or the provider is still running", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.tool("cancel", { id });
    h.wire.failNextRequest = 503;
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "running", cancelRequested: true });
    h.wire.cancelPending = true;
    await h.poll(id);
    expect((await h.state(id)).nextPollAt!.getTime()).toBeGreaterThan(Date.now() + 1_000);
    expect(await h.state(id)).toMatchObject({ status: "running", cancelRequested: true });
    h.wire.cancelPending = false;
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "cancelled", cancelRequested: false });
  });

  it.each([
    ["accepted", true],
    ["never accepted", false],
  ])("cancels an ambiguous follow-up that was %s", async (_label, accepted) => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.finish(id);
    const oldRun = (await h.state(id)).latestRunId!;
    await h.tool("reply", { id, prompt: "Tests" });
    if (accepted) h.wire.loseNextReplyResponse = true;
    else
      h.connection.provider = new CursorCloudAgentProvider({
        apiKey: "fake-key",
        fetch: async (input, init) =>
          init?.method === "POST" ? new Response(null, { status: 503 }) : h.wire.fetch(input, init),
      });
    await h.poll(id);
    expect((await h.state(id)).followupDispatchedAt).not.toBeNull();
    await h.tool("cancel", { id });
    h.wire.staleLatestRunId = oldRun;
    await h.poll(id);
    if (!accepted) {
      // A late acceptance could still appear, so cancellation waits for the run list to settle.
      expect(await h.state(id)).toMatchObject({ status: "running", cancelRequested: true });
      await h.settle(id);
      await h.poll(id);
    }
    expect(await h.state(id)).toMatchObject({
      status: "cancelled",
      cancelRequested: false,
      followup: null,
      followupDispatchedAt: null,
      nextPollAt: null,
    });
    expect((await h.runs(id)).map((run) => run.status)).toEqual(
      accepted ? ["FINISHED", "CANCELLED"] : ["FINISHED"],
    );
  });

  it("cancels a queued follow-up without dispatching it", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.finish(id);
    await h.tool("reply", { id, prompt: "Tests" });
    await h.tool("cancel", { id });
    const requests = h.wire.requests.length;
    await h.poll(id);
    expect(h.wire.requests).toHaveLength(requests);
    expect(await h.state(id)).toMatchObject({ status: "cancelled", followup: null });
  });

  it("cancels a locally refused reply without contacting the provider again", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.finish(id);
    await h.tool("reply", { id, prompt: "Tests" });
    vi.spyOn(h.connection.provider, "reply").mockImplementationOnce(async () => {
      await h.tool("cancel", { id });
      throw new CloudAgentPermissionDenied();
    });
    await h.poll(id);
    const requests = h.wire.requests.length;
    await h.poll(id);
    expect(h.wire.requests).toHaveLength(requests);
    expect(await h.state(id)).toMatchObject({
      status: "cancelled",
      followup: null,
      followupDispatchedAt: null,
    });
  });

  it("recovers remote identity after the database fails following an accepted create", async () => {
    const h = await setup();
    const id = await h.launch();
    const original = h.connection.provider.launch.bind(h.connection.provider);
    vi.spyOn(h.connection.provider, "launch").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("Database unavailable"));
      return result;
    });
    await h.poll(id);
    expect((await h.state(id)).remoteId).toBeNull();
    await h.poll(id);
    expect((await h.state(id)).remoteId).toBeTruthy();
    expect(h.wire.agents.size).toBe(1);
  });

  it("settles a cancellation racing a local permission refusal without dispatching", async () => {
    const h = await setup();
    const id = await h.launch();
    const launch = vi.spyOn(h.connection.provider, "launch").mockImplementation(async () => {
      await h.tool("cancel", { id });
      throw new CloudAgentPermissionDenied();
    });
    await h.poll(id);
    await h.poll(id);
    expect(launch).toHaveBeenCalledOnce();
    expect(await h.state(id)).toMatchObject({
      status: "cancelled",
      nextPollAt: null,
      launchDispatched: false,
    });
  });

  it("fences concurrent pollers and preserves cancellation during launch", async () => {
    const h = await setup();
    const id = await h.launch();
    const entered = deferred();
    const release = deferred();
    const original = h.connection.provider.launch.bind(h.connection.provider);
    vi.spyOn(h.connection.provider, "launch").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return original(...args);
    });
    const polling = h.poll(id);
    await entered.promise;
    await h.poll(id);
    await h.tool("cancel", { id });
    release.resolve();
    await polling;
    await h.poll(id);
    await h.poll(id);
    expect(h.wire.agents.size).toBe(1);
    expect(await h.state(id)).toMatchObject({ status: "cancelled", cancelRequested: false });
  });

  it("rejects overlapping follow-ups and preserves remote failure as a terminal result", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    expect(await h.tool("reply", { id, prompt: "Busy" })).toHaveProperty("error");
    h.wire.complete((await h.state(id)).remoteId!, { failed: true });
    await h.poll(id);
    expect((await h.state(id)).status).toBe("failed");
    expect(await h.wakes()).toHaveLength(1);
    await h.tool("reply", { id, prompt: "Try again" });
    expect(await h.tool("reply", { id, prompt: "Duplicate" })).toHaveProperty("error");
  });

  it("marks definitive create rejection failed while retaining retryable network failures", async () => {
    const h = await setup();
    const id = await h.launch();
    h.wire.failNextRequest = 503;
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "running", errorCount: 1 });
    h.wire.failNextRequest = 400;
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "failed", nextPollAt: null });
    expect(await h.wakes()).toHaveLength(1);
    expect(h.wire.agents.size).toBe(0);
  });

  it("stops polling a remote agent or run that no longer exists", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    h.wire.agents.delete((await h.state(id)).remoteId!);
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "failed", nextPollAt: null });
    expect(await h.wakes()).toHaveLength(1);
    const cancelled = await setup();
    const cancelledId = await cancelled.launch();
    await cancelled.poll(cancelledId);
    await cancelled.tool("cancel", { id: cancelledId });
    cancelled.wire.agents.delete((await cancelled.state(cancelledId)).remoteId!);
    await cancelled.poll(cancelledId);
    expect(await cancelled.state(cancelledId)).toMatchObject({
      status: "cancelled",
      cancelRequested: false,
      nextPollAt: null,
    });
  });

  it("keeps polling through unknown statuses, a rejected key, and rate limits", async () => {
    const h = await setup();
    const id = await h.launch();
    h.wire.apiKey = "revoked-key";
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "running", remoteId: null, errorCount: 1 });
    h.wire.apiKey = "fake-key";
    await h.poll(id);
    const remoteId = (await h.state(id)).remoteId!;
    expect(remoteId).toBeTruthy();
    h.wire.setRunStatus(remoteId, "SOME_FUTURE_STATUS");
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "running", errorCount: 0 });
    h.wire.apiKey = "revoked-key";
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "running", errorCount: 1 });
    h.wire.apiKey = "fake-key";
    h.wire.failNextRequest = 429;
    await h.poll(id);
    expect((await h.state(id)).nextPollAt!.getTime()).toBeGreaterThan(Date.now() + 29_000);
    await h.finish(id);
    expect(await h.state(id)).toMatchObject({ status: "finished", errorCount: 0 });
  });

  it("leaves a rate-limited agent's scheduled poll alone when its status is read", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    h.wire.failNextRequest = 429;
    await h.poll(id);
    const before = await h.state(id);
    expect(before.nextPollAt!.getTime()).toBeGreaterThan(Date.now() + 29_000);
    h.enqueue.mockClear();
    expect(await h.tool("status", { id })).toMatchObject({ id, status: "running" });
    expect(h.enqueue).not.toHaveBeenCalled();
    expect((await h.state(id)).nextPollAt).toEqual(before.nextPollAt);
  });

  it("keeps a cancel's immediate poll when the status is read afterwards", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    h.wire.failNextRequest = 429;
    await h.poll(id);
    h.enqueue.mockClear();
    await h.tool("cancel", { id });
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue.mock.calls[0]![0].availableAt).toBeUndefined();
    await h.tool("status", { id });
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });

  it("reports a follow-up to an expired agent as expired", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.finish(id);
    h.wire.archive((await h.state(id)).remoteId!);
    await h.tool("reply", { id, prompt: "Add tests" });
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({
      status: "expired",
      followup: null,
      followupDispatchedAt: null,
      nextPollAt: null,
    });
    expect(await h.wakes()).toHaveLength(2);
  });

  it("resends a follow-up the provider refused for its key or rate limit", async () => {
    const h = await setup();
    const id = await h.launch();
    await h.poll(id);
    await h.finish(id);
    await h.tool("reply", { id, prompt: "Add tests" });
    h.wire.apiKey = "revoked-key";
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ status: "running", followupDispatchedAt: null });
    h.wire.apiKey = "fake-key";
    const replies = () =>
      h.wire.requests.filter(
        (request) => request.method === "POST" && request.path.endsWith("/runs"),
      ).length;
    h.wire.requests.length = 0;
    // The pre-read succeeds; the follow-up POST itself is rate limited.
    let limited = false;
    h.connection.provider = new CursorCloudAgentProvider({
      apiKey: "fake-key",
      fetch: async (input, init) => {
        if (!limited && init?.method === "POST") {
          limited = true;
          h.wire.failNextRequest = 429;
        }
        return h.wire.fetch(input, init);
      },
    });
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ followupDispatchedAt: null });
    expect((await h.state(id)).nextPollAt!.getTime()).toBeGreaterThan(Date.now() + 29_000);
    await h.poll(id);
    expect(await h.state(id)).toMatchObject({ followup: null, status: "running" });
    expect(replies()).toBe(2);
  });

  describe("on a T3 Code environment the user connected", () => {
    const secrets = new EncryptedSecretStore("test-only-encryption-key");

    /** An MCP server connected over OAuth, as Rakazo stores it after T3 Code's approval. */
    async function connectServer(
      owner: { spaceId: string; userId: string },
      overrides: {
        scope?: string;
        token?: string | null;
        enabled?: boolean;
        secret?: boolean;
        allBots?: boolean;
        organizationId?: string;
      } = {},
    ) {
      const slug = `t3-${randomUUID()}`;
      const endpoint = `https://${slug}.example.test/mcp`;
      const material: OAuthMaterial = {
        oauth: {
          ...(overrides.token === null
            ? {}
            : {
                tokens: {
                  access_token: overrides.token ?? T3_TOKEN,
                  token_type: "Bearer",
                  expires_in: 30 * 24 * 3600,
                  scope: overrides.scope ?? "orchestration:read orchestration:operate",
                },
                obtainedAt: Date.now(),
              }),
          clientInformation: { client_id: "client-1" },
          discoveryState: {
            authorizationServerUrl: new URL(endpoint).origin,
            resourceMetadata: { resource: endpoint, resource_name: "T3 Code" },
          },
        },
      };
      return runAsSystem("test fixture", async () => {
        const stored = await secrets.put(JSON.stringify(material), {
          operationId: "test",
          traceId: "test",
          ...owner,
          signal: new AbortController().signal,
        });
        const ownership = overrides.organizationId
          ? { organizationId: overrides.organizationId }
          : owner;
        await prisma.secret.create({
          data: { id: stored.id, ...ownership, kind: "mcp", ciphertext: stored.ciphertext },
        });
        return prisma.mcpServer.create({
          data: {
            ...ownership,
            slug,
            name: slug,
            transport: "streamable_http",
            endpoint,
            enabled: overrides.enabled ?? true,
            allBots: overrides.allBots ?? false,
            secretId: overrides.secret === false ? null : stored.id,
          },
        });
      });
    }

    async function connected() {
      const h = await setup();
      const actor = { spaceId: h.id, userId: h.id };
      const t3 = new T3McpEmulator();
      const broker = new McpOAuthBroker(withSecretPersistence(prisma, secrets), secrets);
      const deps = {
        ...h.deps,
        userCloudAgents: new T3CodeConnections(prisma, broker, {
          fetch: t3.fetch,
          resolveHostname: async () => [{ address: "203.0.113.10", family: 4 as const }],
        }),
      };
      const forActor = () => runAsSystem("agent run", () => cloudAgentForActor(deps, actor));
      // What a run does: its tools act on the connection resolved for its user.
      const tool = async (name: string, args: Record<string, unknown>) =>
        runAsSystem("agent run tool call", async () =>
          executeCloudAgentTool(
            {
              ...deps,
              cloudAgent: await cloudAgentForActor(deps, { ...actor, botIds: [h.bot.id] }),
              deployment: h.connection,
            },
            { ...h.context, operationId: randomUUID() },
            h.run,
            `cloud_agent_${name}`,
            args,
          ),
        );
      const launch = async (args: Record<string, unknown> = {}) => {
        const result = await tool("launch", { prompt: "Add README", ...args });
        if (!("id" in result)) throw new Error("Launch failed");
        return result.id;
      };
      const poll = (agentId: string) =>
        runAsSystem("cloud agent poll job", () => pollCloudAgent(deps, { agentId }));
      return { h, actor, t3, deps, forActor, tool, launch, poll };
    }

    it("returns a retried launch's agent after new agents moved to the deployment's provider", async () => {
      const { h, actor, deps, forActor } = await connected();
      const server = await connectServer(actor, { organizationId: h.id, allBots: true });
      const operationId = randomUUID();
      const launch = (cloudAgent: CloudAgentConnection) =>
        runAsSystem("agent run tool call", () =>
          executeCloudAgentTool(
            { ...deps, cloudAgent, deployment: h.connection },
            { ...h.context, operationId },
            h.run,
            "cloud_agent_launch",
            { prompt: "Add README" },
          ),
        );
      const first = await launch((await forActor())!);
      expect(
        await asSystem(prisma).cloudAgent.findFirst({ where: { operationKey: operationId } }),
      ).toMatchObject({
        providerKey: `mcp:${server.id}`,
      });
      await asSystem(prisma).mcpServer.update({
        where: { id: server.id },
        data: { organizationTools: ["t3_thread_read", "t3_thread_send"] },
      });
      const replyOnly = await runAsSystem("agent run", () =>
        cloudAgentForActor({ userCloudAgents: deps.userCloudAgents }, actor),
      );
      expect(replyOnly?.provider.describe().capabilities.launch).toBe(false);
      expect(await launch(replyOnly!)).toMatchObject({ id: (first as { id: string }).id });
      // The run retries the call after the T3 Code grant lapsed: new agents use the deployment's.
      expect(await launch(h.connection)).toMatchObject({ id: (first as { id: string }).id });
    });

    it("offers only the actor's connected T3 Code server in this Space, else the deployment's", async () => {
      const { h, actor, forActor } = await connected();
      const other = await setup();
      const otherSpace = await runAsSystem("test fixture", () =>
        prisma.space.create({
          data: { id: randomUUID(), organizationId: h.id, name: "Other", isDefault: false },
        }),
      );
      await connectServer(actor, { scope: "read write" });
      await connectServer(actor, { enabled: false });
      await connectServer(actor, { secret: false });
      await connectServer(actor, { token: null });
      await connectServer({ spaceId: h.id, userId: other.id });
      await connectServer({ spaceId: otherSpace.id, userId: h.id });
      // Cursor's deployment connection is unchanged while the user has no T3 Code connection.
      expect((await forActor())!.key).toBe(h.connection.key);
      const server = await connectServer(actor);
      expect(await forActor()).toMatchObject({
        key: `mcp:${server.id}`,
        baseUrl: server.endpoint,
        spaceId: h.id,
      });
    });

    it("offers a server only to the agents it is assigned to", async () => {
      const { h, actor, deps } = await connected();
      const forBot = (botId: string) =>
        runAsSystem("agent run", () => cloudAgentForActor(deps, { ...actor, botIds: [botId] }));
      const other = await runAsSystem("test fixture", () =>
        prisma.bot.create({
          data: { spaceId: h.id, userId: h.id, name: "Other", color: "test-color" },
        }),
      );
      const server = await connectServer(actor);
      await runAsSystem("test fixture", () =>
        prisma.botMcpServer.create({
          data: { spaceId: h.id, userId: h.id, botId: other.id, serverId: server.id },
        }),
      );
      expect((await forBot(h.bot.id))!.key).toBe(h.connection.key);
      expect((await forBot(other.id))!.key).toBe(`mcp:${server.id}`);
      const shared = await connectServer(actor, { allBots: true });
      expect((await forBot(h.bot.id))!.key).toBe(`mcp:${shared.id}`);
    });

    it("keeps the deployment's agents reachable once the user connects T3 Code", async () => {
      const { h, actor, tool, forActor } = await connected();
      const cursor = await h.tool("launch", { prompt: "Fix tests" });
      if (!("id" in cursor)) throw new Error("Launch failed");
      await connectServer(actor);
      expect((await forActor())!.key).not.toBe(h.connection.key);
      expect(await tool("status", { id: cursor.id })).toMatchObject({ id: cursor.id });
      await h.poll(cursor.id);
      await tool("cancel", { id: cursor.id });
      await h.poll(cursor.id);
      expect(await h.state(cursor.id)).toMatchObject({
        providerKey: h.connection.key,
        status: "cancelled",
      });
    });

    it("launches, follows, reconciles and cancels an agent through the connection", async () => {
      const { h, actor, t3, deps, tool, launch, poll } = await connected();
      const server = await connectServer(actor, { allBots: true });
      const id = await launch();
      expect(await h.state(id)).toMatchObject({ providerKey: `mcp:${server.id}` });
      h.enqueue.mockClear();
      await runAsSystem("job reconciler", () => reconcileCloudAgents(deps));
      expect(h.enqueue).toHaveBeenCalledWith(
        expect.objectContaining({ name: "cloud_agent.poll", payload: { agentId: id } }),
      );
      h.enqueue.mockClear();
      await runAsSystem("job reconciler", () => reconcileCloudAgents(h.deps));
      expect(h.enqueue).not.toHaveBeenCalled();
      await poll(id);
      const { remoteId } = await h.state(id);
      expect(t3.threads.has(remoteId!)).toBe(true);
      // The deployment's tools still reach the user's agents on their own environment.
      expect(await h.tool("status", { id })).toMatchObject({ id, status: "running" });
      await tool("cancel", { id });
      await poll(id);
      // T3 Code ends the run once its agent stops, so the next poll observes it.
      expect(await h.state(id)).toMatchObject({ status: "running", cancelRequested: true });
      await poll(id);
      expect(await h.state(id)).toMatchObject({ status: "cancelled", nextPollAt: null });
      expect(t3.calls.map((call) => call.tool)).toContain("t3_thread_interrupt");
    });

    it("ends a follow-up T3 Code holds instead of polling it forever", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const { h, actor, t3, tool, launch, poll } = await connected();
        await connectServer(actor, { allBots: true });
        const id = await launch({ repository: "https://github.com/example/demo" });
        await poll(id);
        // Stopped while T3 Code set up its worktree, the thread holds what is sent next.
        await tool("cancel", { id });
        await poll(id);
        await poll(id);
        expect(await h.state(id)).toMatchObject({ status: "cancelled" });
        await tool("reply", { id, prompt: "Try again" });
        await poll(id);
        await poll(id);
        expect(await h.state(id)).toMatchObject({ status: "running" });
        vi.setSystemTime(Date.now() + 61_000);
        await poll(id);
        expect(await h.state(id)).toMatchObject({ status: "failed", nextPollAt: null });
        expect(t3.calls.at(-1)).toMatchObject({ tool: "t3_queue", args: { action: "cancel" } });
        expect(await h.wakes()).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("sends a follow-up T3 Code did not take after a newer run started there", async () => {
      const { h, actor, t3, tool, launch, poll } = await connected();
      await connectServer(actor, { allBots: true });
      const id = await launch();
      await poll(id);
      const remoteId = (await h.state(id)).remoteId!;
      t3.complete(remoteId);
      await poll(id);
      expect(await h.state(id)).toMatchObject({ status: "finished" });
      // A newer run starts in T3 Code itself after the card stopped polling.
      t3.continueRun(remoteId);
      await tool("reply", { id, prompt: "Add tests" });
      t3.failNext = { status: 500, tool: "t3_thread_send" };
      await poll(id);
      await poll(id);
      expect(await h.state(id)).toMatchObject({ followup: { prompt: "Add tests" } });
      await h.settle(id);
      await poll(id);
      await poll(id);
      expect(await h.state(id)).toMatchObject({ status: "running", followup: null });
      expect(t3.calls.filter((call) => call.tool === "t3_thread_send")).toHaveLength(2);
      expect(t3.threads.get(remoteId)!.runs).toHaveLength(3);
      expect(await h.wakes()).toHaveLength(1);
    });

    it("settles a cancel of an agent whose launch T3 Code refused", async () => {
      const { h, actor, tool, launch, poll } = await connected();
      await connectServer(actor, { allBots: true });
      // T3 Code has no project for this repository, so nothing remote is ever created.
      const id = await launch({ repository: "https://github.com/example/missing" });
      await poll(id);
      expect(await h.state(id)).toMatchObject({
        status: "failed",
        remoteId: null,
        nextPollAt: null,
      });
      expect(await tool("cancel", { id })).toMatchObject({ cancellationPending: true });
      await poll(id);
      expect(await h.state(id)).toMatchObject({
        status: "failed",
        cancelRequested: false,
        nextPollAt: null,
        errorCount: 0,
      });
      expect(await h.wakes()).toHaveLength(1);
    });

    it.each(["cancel", "clear"])("recovers a blocked launch replay after %s", async (mode) => {
      const { h, actor, t3, tool, launch, poll } = await connected();
      const server = await connectServer(actor, { allBots: true });
      const allow = (allBots: boolean) =>
        runAsSystem("test fixture", () =>
          prisma.mcpServer.update({ where: { id: server.id }, data: { allBots } }),
        );
      const id = await launch();
      t3.loseNextResponse = true;
      await poll(id);
      const [remoteId] = t3.threads.keys();
      expect(remoteId).toBeDefined();
      await allow(false);
      if (mode === "clear") await h.clear();
      else await tool("cancel", { id });
      const calls = t3.calls.length;
      await poll(id);
      expect(t3.calls).toHaveLength(calls);
      expect(await h.state(id)).toMatchObject({
        status: "running",
        remoteId: null,
        cancelRequested: true,
        nextPollAt: expect.any(Date),
      });
      await allow(true);
      await poll(id);
      expect((await h.state(id)).remoteId).toBe(remoteId);
      expect(t3.threads.size).toBe(1);
      await poll(id);
      await poll(id);
      expect(await h.state(id)).toMatchObject({ status: "cancelled", nextPollAt: null });
    });

    it("retires a blocked replay when the bot that could recover it is gone", async () => {
      const { h, actor, t3, launch, poll } = await connected();
      const server = await connectServer(actor);
      await asSystem(prisma).botMcpServer.create({
        data: { ...actor, botId: h.bot.id, serverId: server.id, allowAllTools: true },
      });
      const id = await launch();
      t3.loseNextResponse = true;
      await poll(id);
      expect(t3.threads.size).toBe(1);
      const calls = t3.calls.length;
      await asSystem(prisma).bot.delete({ where: { id: h.bot.id } });
      await poll(id);
      expect(t3.calls).toHaveLength(calls);
      expect(await h.state(id)).toMatchObject({
        status: "failed",
        launchRequest: {},
        nextPollAt: null,
      });
      expect(await h.wakes()).toHaveLength(0);
    });

    it("replies on the original shared connection without permission to launch another agent", async () => {
      const { h, actor, deps, launch, poll, t3 } = await connected();
      const server = await connectServer(actor, { allBots: true, organizationId: h.id });
      const id = await launch();
      await poll(id);
      t3.complete((await h.state(id)).remoteId!);
      await poll(id);
      await asSystem(prisma).mcpServer.update({
        where: { id: server.id },
        data: { organizationTools: ["t3_thread_read", "t3_thread_send"] },
      });
      const cloudAgent = await runAsSystem("resolve an existing agent", () =>
        cloudAgentForActor(
          { userCloudAgents: deps.userCloudAgents },
          { ...actor, botIds: [h.bot.id] },
        ),
      );
      const submit = (name: string, args: Record<string, unknown>) =>
        runAsSystem("agent run", () =>
          executeCloudAgentTool(
            { ...deps, cloudAgent },
            { ...h.context, operationId: randomUUID() },
            h.run,
            name,
            args,
          ),
        );
      expect(await submit("cloud_agent_launch", { prompt: "Another" })).toHaveProperty("error");
      expect(await submit("cloud_agent_reply", { id, prompt: "Continue" })).toMatchObject({ id });
      await poll(id);
      expect(t3.calls.at(-1)?.tool).toBe("t3_thread_send");
    });

    it("keeps status and cancellation usable after revocation without a deployment provider", async () => {
      const { h, actor, deps, launch, poll } = await connected();
      const server = await connectServer(actor, { allBots: true });
      const id = await launch();
      await poll(id);
      await runAsSystem("test fixture", () =>
        prisma.mcpServer.update({
          where: { id: server.id },
          data: { allBots: false },
        }),
      );
      const cleanupDeps = { ...deps, cloudAgent: null };
      expect(
        await runAsSystem("agent run", () =>
          cloudAgentForActor(cleanupDeps, { ...actor, botIds: [h.bot.id] }),
        ),
      ).toBeNull();
      const cleanupTool = (name: string, args: Record<string, unknown>) =>
        runAsSystem("agent run", () =>
          executeCloudAgentTool(cleanupDeps, h.context, h.run, `cloud_agent_${name}`, args),
        );
      expect(await cleanupTool("status", { id })).toMatchObject({ id, status: "running" });
      for (const name of ["launch", "reply"]) {
        expect(await cleanupTool(name, { id, prompt: "Task" })).toEqual({
          error: "Cloud agents are not configured for this space.",
        });
      }
      expect(await cleanupTool("cancel", { id })).toMatchObject({ id, cancellationPending: true });
      await poll(id);
      await poll(id);
      expect(await h.state(id)).toMatchObject({ status: "cancelled", nextPollAt: null });
    });

    it.each([
      ["launch", "remove"],
      ["launch", "restrict"],
      ["reply", "remove"],
      ["reply", "restrict"],
    ])("blocks a queued %s after permissions change by %s", async (operation, revoke) => {
      const { h, actor, t3, tool, launch, poll } = await connected();
      const server = await connectServer(actor);
      const assignment = await runAsSystem("test fixture", () =>
        prisma.botMcpServer.create({
          data: { ...actor, botId: h.bot.id, serverId: server.id, allowAllTools: true },
        }),
      );
      const id = await launch();
      if (operation === "reply") {
        await poll(id);
        t3.complete((await h.state(id)).remoteId!);
        await poll(id);
        expect(await tool("reply", { id, prompt: "Continue" })).toMatchObject({ id });
      }
      await runAsSystem("test fixture", async () => {
        if (revoke === "remove") await prisma.botMcpServer.delete({ where: { id: assignment.id } });
        else
          await prisma.botMcpServer.update({
            where: { id: assignment.id },
            data: { allowAllTools: false, allowedTools: ["t3_thread_read"] },
          });
      });
      const calls = t3.calls.length;
      await poll(id);
      // A follow-up first reads which run is newest, a status read revocation still allows.
      expect(t3.calls.slice(calls).map(({ tool }) => tool)).toEqual(
        operation === "reply" ? ["t3_thread_read"] : [],
      );
      expect(await tool("reply", { id, prompt: "Restart" })).toEqual({
        error: "Unknown cloud agent.",
      });
      if (operation === "launch") {
        expect(await h.state(id)).toMatchObject({
          status: "failed",
          nextPollAt: null,
          launchRequest: {},
          launchDispatched: false,
        });
        return;
      }
      expect(await h.state(id)).toMatchObject({
        status: "running",
        nextPollAt: expect.any(Date),
        followup: { prompt: "Continue" },
        followupDispatchedAt: null,
      });
      if (revoke === "remove") {
        await tool("cancel", { id });
        await poll(id);
        expect(await h.state(id)).toMatchObject({
          status: "cancelled",
          followup: null,
          nextPollAt: null,
        });
        expect(t3.calls.some(({ tool }) => tool === "t3_thread_send")).toBe(false);
      } else {
        await asSystem(prisma).botMcpServer.update({
          where: { id: assignment.id },
          data: { allowAllTools: true },
        });
        await poll(id);
        expect(t3.calls.filter(({ tool }) => tool === "t3_thread_send")).toHaveLength(1);
        expect(await h.state(id)).toMatchObject({ status: "running", followup: null });
        t3.complete((await h.state(id)).remoteId!);
        await poll(id);
        expect(await h.state(id)).toMatchObject({ status: "finished", nextPollAt: null });
      }
    });

    it("ends the card as expired once T3 Code refuses the token or the server is removed", async () => {
      const { h, actor, t3, launch, poll, forActor } = await connected();
      await connectServer(actor, { allBots: true });
      const id = await launch();
      await poll(id);
      t3.token = "revoked";
      await poll(id);
      expect(await h.state(id)).toMatchObject({ status: "expired", nextPollAt: null });
      expect(await h.wakes()).toHaveLength(1);
      // The token is dropped, so MCP servers list it as needing a reconnect.
      expect((await forActor())!.key).toBe(h.connection.key);
      t3.token = T3_TOKEN;
      const removed = await connectServer(actor, { allBots: true });
      const next = await launch();
      expect(await h.state(next)).toMatchObject({ providerKey: `mcp:${removed.id}` });
      await runAsSystem("test fixture", () =>
        prisma.mcpServer.delete({ where: { id: removed.id } }),
      );
      const calls = t3.calls.length;
      await poll(next);
      expect(await h.state(next)).toMatchObject({ status: "expired", nextPollAt: null });
      expect(t3.calls).toHaveLength(calls);
      expect(await h.wakes()).toHaveLength(2);
    });
  });
});
