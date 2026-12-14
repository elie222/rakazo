import type {
  AgentHomeStore,
  AgentRuntime,
  ArtifactStore,
  SandboxProvider,
  SecretStore,
} from "@autobots/adapter-kit";
import { deferred } from "@autobots/core/test-async";
import type { PrismaClient, ThreadEvents } from "@autobots/db";
import { createDb, runAsSystem, runAsTenant } from "@autobots/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { InMemoryRealtimeFanout } from "../../notifications/realtime.js";
import { createBackgroundJobHandlers } from "../wakeups/background-job-handlers.js";
import { RunJobPublisher, RunStarter, RunWorkerHost } from "../wakeups/run-wakeup.js";
import { createReservedGraphileJobWorkerHost, GraphileJobPublisher } from "../wakeups/wakeup.js";
import type { createRunExecutor } from "./executor.js";

// Needs DATABASE_URL as the runtime login and DATABASE_MIGRATION_URL as the owner,
// as `pnpm test:integration` provides.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

describePostgres("tenant-scoped background jobs (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `tenant-jobs-org-${suffix}`;
  const tenants = ["a", "b"].map((name) => ({
    name,
    userId: `tenant-jobs-user-${name}-${suffix}`,
    spaceId: `tenant-jobs-space-${name}-${suffix}`,
    botId: `tenant-jobs-bot-${name}-${suffix}`,
    threadId: `tenant-jobs-thread-${name}-${suffix}`,
    runId: `tenant-jobs-run-${name}-${suffix}`,
  }));
  const [a, b] = tenants as [(typeof tenants)[0], (typeof tenants)[0]];
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;

  beforeAll(() => runAsSystem("test fixture", seed));

  async function seed() {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 6 });
    const o = owner.prisma;
    await o.organization.create({
      data: { id: organizationId, name: "Jobs", slug: organizationId, createdAt: new Date() },
    });
    for (const t of tenants) {
      await o.user.create({
        data: {
          id: t.userId,
          name: t.name,
          email: `${t.userId}@autobots.test`,
          emailVerified: true,
        },
      });
      await o.space.create({ data: { id: t.spaceId, organizationId, name: t.name } });
      await o.bot.create({
        data: { id: t.botId, spaceId: t.spaceId, userId: t.userId, name: t.name, color: "#000" },
      });
      await o.thread.create({
        data: { id: t.threadId, spaceId: t.spaceId, userId: t.userId, botId: t.botId },
      });
      await o.message.create({
        data: { threadId: t.threadId, seq: 1, role: "user", blocks: [{ text: t.name }] },
      });
      await o.connection.create({
        data: {
          spaceId: t.spaceId,
          userId: t.userId,
          connectorId: "composio",
          provider: "test",
          displayName: t.name,
          status: "connected",
        },
      });
      const task = await o.task.create({
        data: {
          spaceId: t.spaceId,
          botId: t.botId,
          threadId: t.threadId,
          userId: t.userId,
          prompt: "p",
          status: "queued",
        },
      });
      await o.run.create({
        data: {
          id: t.runId,
          spaceId: t.spaceId,
          botId: t.botId,
          threadId: t.threadId,
          taskId: task.id,
          userId: t.userId,
          status: "queued",
          trigger: "created",
        },
      });
    }
  }

  afterAll(async () => {
    if (!owner) return;
    await owner.prisma.organization.deleteMany({ where: { id: organizationId } });
    await owner.prisma.user.deleteMany({ where: { id: { in: tenants.map((t) => t.userId) } } });
    for (const handle of [owner, app]) {
      await handle.prisma.$disconnect();
      await handle.pool.end();
    }
  });

  /** A run whose tool forgets every filter: it sees only what the database lets it. */
  function careless(prisma: PrismaClient, afterHandoff?: Promise<void>, claim = false) {
    const seen = new Map<string, { messages: string[]; connections: string[] }>();
    const ours = (ids: string[], key: "threadId" | "spaceId") =>
      [...new Set(ids)].filter((id) => tenants.some((t) => t[key] === id));
    const continueRun = vi.fn(
      async (runId: string, _workerId?: string, onRunStarted?: () => void) => {
        if (claim) {
          const claimed = await prisma.run.updateMany({
            where: { id: runId, status: "queued" },
            data: { status: "running" },
          });
          if (claimed.count !== 1) return;
        }
        onRunStarted?.();
        await afterHandoff;
        const messages = await prisma.message.findMany({ select: { threadId: true } });
        const connections = await prisma.connection.findMany({ select: { spaceId: true } });
        seen.set(runId, {
          messages: ours(
            messages.map((row) => row.threadId),
            "threadId",
          ),
          connections: ours(
            connections.flatMap((row) => (row.spaceId ? [row.spaceId] : [])),
            "spaceId",
          ),
        });
      },
    );
    const handlers = createBackgroundJobHandlers({
      executor: { continueRun } as unknown as ReturnType<typeof createRunExecutor>,
      prisma,
      sandbox: {} as SandboxProvider,
      home: {} as AgentHomeStore,
      artifacts: {} as ArtifactStore,
      jobs: { enqueue: vi.fn(async () => undefined) } as never,
      events: {} as ThreadEvents,
      workerId: "tenant-jobs",
      runtime: {} as AgentRuntime,
      secretStore: {} as SecretStore,
      memoryProviders: { resolve: vi.fn(async () => null) },
    });
    return { handlers, seen, continueRun };
  }

  it("limits a run's unscoped reads to the run's own Space", async () => {
    const { handlers, seen } = careless(app.prisma);
    await handlers["run.continue"]({ runId: a.runId });
    await handlers["run.continue"]({ runId: b.runId });
    expect(seen.get(a.runId)).toEqual({ messages: [a.threadId], connections: [a.spaceId] });
    expect(seen.get(b.runId)).toEqual({ messages: [b.threadId], connections: [b.spaceId] });
  });

  it("preserves tenant scope after direct wakeup handoff without a queue job", async () => {
    await runAsSystem("reset direct dispatch fixtures", () =>
      owner.prisma.run.updateMany({
        where: { id: { in: tenants.map((tenant) => tenant.runId) } },
        data: { status: "queued" },
      }),
    );
    const pending = deferred();
    const { handlers, seen, continueRun } = careless(app.prisma, pending.promise, true);
    const realtime = new InMemoryRealtimeFanout();
    const background = {
      enqueue: vi.fn(),
      enqueueIn: vi.fn(),
      enqueueManyIn: vi.fn(),
      cancelIn: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn(),
      pendingUntil: vi.fn(async () => ({ until: null, own: false })),
      lockQueueIn: vi.fn(),
      releaseFollowersIn: vi.fn(),
    };
    const starter = new RunStarter(realtime);
    const publisher = new RunJobPublisher(app.prisma, background, starter);
    const host = new RunWorkerHost(app.prisma, realtime, starter, { intervalMs: 25 });
    try {
      await host.start(handlers);
      for (const tenant of tenants)
        await runAsTenant(tenant, () =>
          publisher.enqueue({ name: "run.continue", payload: { runId: tenant.runId } }),
        );
      await vi.waitFor(() => expect(continueRun).toHaveBeenCalledTimes(2));
      expect(background.enqueue).not.toHaveBeenCalled();
      expect(seen.size).toBe(0);
      pending.resolve();
      await vi.waitFor(() => expect(seen.size).toBe(2));
      expect(seen.get(a.runId)).toEqual({ messages: [a.threadId], connections: [a.spaceId] });
      expect(seen.get(b.runId)).toEqual({ messages: [b.threadId], connections: [b.spaceId] });
    } finally {
      pending.resolve();
      await host.stop();
      await runAsSystem("reset direct dispatch fixtures", () =>
        owner.prisma.run.updateMany({
          where: { id: { in: tenants.map((tenant) => tenant.runId) } },
          data: { status: "queued" },
        }),
      );
    }
  });

  it("runs tenant jobs through the Graphile queue", async () => {
    const afterHandoff = deferred();
    const { handlers, seen, continueRun } = careless(app.prisma, afterHandoff.promise);
    const publisher = new GraphileJobPublisher(app.pool, app.prisma);
    const host = createReservedGraphileJobWorkerHost(app.pool, {
      concurrency: 2,
      pollInterval: 25,
    });
    try {
      await host.start(handlers);
      for (const t of tenants) {
        await runAsTenant(t, () =>
          publisher.enqueue({ name: "run.continue", payload: { runId: t.runId } }),
        );
      }
      // A job whose run is gone has nothing to act on and completes.
      await runAsTenant(a, () =>
        publisher.enqueue({ name: "run.continue", payload: { runId: `gone-${suffix}` } }),
      );
      await vi.waitFor(
        async () => {
          const pending = await owner.pool.query(
            `SELECT count(*)::int AS count FROM graphile_worker._private_jobs j
             JOIN graphile_worker._private_tasks t ON t.id = j.task_id
             WHERE t.identifier IN ('run.continue', 'run.interactive') AND j.payload::text LIKE $1`,
            [`%${suffix}%`],
          );
          expect(pending.rows[0].count).toBe(0);
        },
        { timeout: 10_000, interval: 50 },
      );
      // Reads happen after Graphile has completed every dispatch delivery.
      expect(seen.size).toBe(0);
      afterHandoff.resolve();
      await vi.waitFor(() => expect(seen.size).toBe(2), { timeout: 10_000, interval: 25 });
      expect(seen.get(a.runId)).toEqual({ messages: [a.threadId], connections: [a.spaceId] });
      expect(seen.get(b.runId)).toEqual({ messages: [b.threadId], connections: [b.spaceId] });
      expect(continueRun).toHaveBeenCalledTimes(2);
    } finally {
      afterHandoff.resolve();
      await host.stop();
      await publisher.close();
    }
  });
});
