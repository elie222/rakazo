import { randomUUID } from "node:crypto";
import { deferred } from "@rakazo/core/test-async";
import { createDb, createThreadEvents, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../assembly/run-context.js";
import { withRunLease } from "../assembly/run-messages.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import type { ToolCall } from "./run-tool-gate.js";
import { FEEDBACK_REPORTS_PER_HOUR, feedbackTools } from "./run-tools-feedback.js";

const postgres =
  process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL ? describe : describe.skip;

type TestRun = {
  id: string;
  spaceId: string;
  userId: string;
  threadId: string;
  botId: string;
};

postgres("feedback hourly limit under concurrency (PostgreSQL)", () => {
  const { prisma, pool } = createDb(process.env.DATABASE_URL ?? "");
  const id = `feedback-limit-${randomUUID()}`;
  const userId = `${id}-user`;
  const organizationId = `${id}-org`;
  const fixture = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
  let runs: [TestRun, TestRun];

  beforeAll(async () => {
    runs = await fixture(async () => {
      await prisma.user.create({
        data: { id: userId, name: "Feedback tester", email: `${id}@rakazo.test` },
      });
      await prisma.organization.create({
        data: { id: organizationId, name: "Feedback tests", slug: id, createdAt: new Date() },
      });
      const created: TestRun[] = [];
      for (const suffix of ["a", "b"]) {
        const spaceId = `${id}-space-${suffix}`;
        await prisma.space.create({
          data: { id: spaceId, organizationId, name: `Feedback tests ${suffix}` },
        });
        const bot = await prisma.bot.create({
          data: {
            spaceId,
            userId,
            name: `Feedback ${suffix}`,
            color: "ink",
            thread: { create: { spaceId, userId } },
          },
          include: { thread: true },
        });
        const threadId = bot.thread!.id;
        const task = await prisma.task.create({
          data: {
            spaceId,
            userId,
            botId: bot.id,
            threadId,
            prompt: "Send feedback",
            status: "running",
          },
        });
        created.push(
          await prisma.run.create({
            data: {
              spaceId,
              userId,
              botId: bot.id,
              threadId,
              taskId: task.id,
              status: "running",
              trigger: "user",
              leaseOwner: `worker-${suffix}`,
              leaseFence: 1,
            },
            select: { id: true, spaceId: true, userId: true, threadId: true, botId: true },
          }),
        );
      }
      return [created[0]!, created[1]!];
    });
  });

  afterAll(async () => {
    try {
      await fixture(async () => {
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: userId } });
      });
      await prisma.$disconnect();
    } finally {
      await pool.end();
    }
  });

  const sendFeedback = (run: TestRun, worker: string, description: string) => {
    const deps = withRunLease(
      {
        prisma,
        events: createThreadEvents(prisma),
      } as unknown as ExecutorDeps,
      run.id,
      { owner: worker, fence: 1 },
    );
    const ctx = {
      deps,
      run: { ...run, trigger: "user" },
      runId: run.id,
      bot: { id: run.botId },
      thread: { id: run.threadId, groupId: null },
      secrets: [],
    } as unknown as RunContext;
    const call = {
      name: "feedback",
      args: { kind: "bug", description },
      executionId: `call-${randomUUID()}`,
      finish: async (result: unknown) => result,
    } as unknown as ToolCall;
    return runAsTenant({ spaceId: run.spaceId, userId: run.userId }, () =>
      feedbackTools.feedback!(ctx, call),
    );
  };

  it("enforces the hourly limit when two runs submit feedback at the same time", async () => {
    const [runA, runB] = runs;
    await fixture(async () => {
      await prisma.feedbackReport.deleteMany({ where: { userId } });
      await prisma.feedbackReport.createMany({
        data: Array.from({ length: FEEDBACK_REPORTS_PER_HOUR - 1 }, (_, index) => ({
          userId,
          spaceId: runA.spaceId,
          botId: runA.botId,
          threadId: runA.threadId,
          runId: runA.id,
          kind: "bug",
          description: `Existing report ${index + 1}`,
        })),
      });
    });

    // Hold runA's thread row FOR SHARE so runA pauses inside its transaction after creating
    // the final allowed report, keeping its advisory lock held while runB attempts to submit.
    const lockHeld = deferred<number>();
    const releaseHold = deferred();
    const hold = fixture(() =>
      prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM threads WHERE id = ${runA.threadId} FOR SHARE`;
          const [row] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          lockHeld.resolve(row!.pid);
          await releaseHold.promise;
        },
        { timeout: 20_000 },
      ),
    ).catch((error) => {
      lockHeld.reject(error);
      throw error;
    });

    const queuedBehind = async (holderPid: number) => {
      const [row] = await fixture(
        () =>
          prisma.$queryRaw<Array<{ waiters: number }>>`
          WITH RECURSIVE queued(pid) AS (
            SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND ${holderPid}::int = ANY(pg_blocking_pids(pid))
            UNION
            SELECT a.pid FROM pg_stat_activity a JOIN queued q ON q.pid = ANY(pg_blocking_pids(a.pid))
            WHERE a.datname = current_database()
          )
          SELECT count(*)::int AS waiters FROM queued`,
      );
      return row?.waiters ?? 0;
    };

    let results: unknown[];
    let first: Promise<unknown> | undefined;
    let second: Promise<unknown> | undefined;
    let secondSettledBeforeRelease = false;
    let settledEarly = false;
    try {
      const holderPid = await lockHeld.promise;
      first = sendFeedback(runA, "worker-a", "First concurrent report");
      await vi.waitFor(
        async () => expect(await queuedBehind(holderPid)).toBeGreaterThanOrEqual(1),
        {
          timeout: 10_000,
        },
      );

      second = sendFeedback(runB, "worker-b", "Second concurrent report").finally(() => {
        secondSettledBeforeRelease = true;
      });
      await vi.waitFor(
        async () => {
          if (secondSettledBeforeRelease) return;
          expect(await queuedBehind(holderPid)).toBeGreaterThanOrEqual(2);
        },
        { timeout: 10_000 },
      );

      settledEarly = secondSettledBeforeRelease;
      releaseHold.resolve();
      await hold;
      results = await Promise.all([first, second]);
    } finally {
      releaseHold.resolve();
      await Promise.allSettled([hold, ...(first ? [first] : []), ...(second ? [second] : [])]);
    }

    expect(results[0]).toEqual({ sent: true, id: expect.any(String) });
    expect(results[1]).toEqual({
      error: "Too many reports in the last hour. Try again later.",
    });
    expect(settledEarly).toBe(false);

    const [totalReports, receiptCounts] = await fixture(() =>
      Promise.all([
        prisma.feedbackReport.count({ where: { userId } }),
        Promise.all([
          prisma.message.count({ where: { threadId: runA.threadId } }),
          prisma.message.count({ where: { threadId: runB.threadId } }),
        ]),
      ]),
    );
    expect(totalReports).toBe(FEEDBACK_REPORTS_PER_HOUR);
    expect(receiptCounts).toEqual([1, 0]);
  }, 30_000);
});
