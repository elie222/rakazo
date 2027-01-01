import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { BackgroundJobHandlers, JobPublisher, JobQueueOrder } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import { stuckWorkStatusMessage } from "@rakazo/core";
import { modelGraph } from "@rakazo/core/node/test-model";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  appendEvent,
  appendEventInTransaction,
  asSystem,
  createDb,
  createThreadEvents,
  finalizeRun,
  memberComputerScopeKey,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { InMemoryRealtimeFanout } from "../../notifications/realtime.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import {
  claimRun,
  requeueComputerRun,
  requeueInterruptedRun,
  retryRunSetup,
  startNextWaitingRun,
} from "../lifecycle/run-lifecycle.js";
import { RunJobPublisher, RunStarter, RunWorkerHost } from "./run-wakeup.js";
import { resumeQuotaWait } from "./wake-run.js";
import { GraphileJobPublisher } from "./wakeup.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

describePostgres("direct run dispatch (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  const address = `dispatch-${randomUUID()}@rakazo.test`;
  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    identity = await runAsSystem("direct dispatch fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
  });
  afterAll(async () => {
    if (identity) {
      await system.messagingIdentity.deleteMany({ where: { address } });
      await system.organization.deleteMany({ where: { id: identity.spaceId } });
      await system.user.deleteMany({ where: { id: identity.userId } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });
  async function createRun(
    data: {
      status?: string;
      wakeAt?: Date;
      leaseExpiresAt?: Date;
      trigger?: string;
      botId?: string;
      threadId?: string;
    } = {},
  ) {
    const { userId, spaceId, botId, threadId } = identity;
    return system.run.create({
      data: {
        userId,
        spaceId,
        botId,
        threadId,
        prompt: "fixture",
        trigger: "user",
        status: "queued",
        ...data,
      },
    });
  }
  const background = () =>
    ({
      enqueue: vi.fn(async () => {
        throw new Error("scheduler must not receive chat");
      }),
      cancel: vi.fn(),
      close: vi.fn(),
    }) as unknown as JobPublisher & JobQueueOrder;
  const wait = async (assertion: () => Promise<void> | void) =>
    vi.waitFor(assertion, { timeout: 5_000, interval: 20 });
  /**
   * A queue check that settles only after stop() drops its result without logging, so a fixed
   * sleep cannot prove a quiet phase stays quiet. The queue check is the host's only raw query:
   * wait for it to settle while its host still runs, then stop.
   */
  function queueCheckRuns() {
    const queryRaw = db.prisma.$queryRaw.bind(db.prisma);
    let settled = 0;
    const spy = vi.spyOn(db.prisma, "$queryRaw").mockImplementation((async (
      query: unknown,
      ...values: unknown[]
    ) => {
      const result = queryRaw(query as never, ...(values as never[]));
      const settle = () => {
        settled += 1;
      };
      // A failed check counts too, and this side branch must not leave an
      // unhandled rejection: the host catches the error on its own branch.
      void Promise.resolve(result).then(settle, settle);
      return result;
    }) as never);
    return {
      spy,
      async run(host: RunWorkerHost) {
        const before = settled;
        await host.start({} as BackgroundJobHandlers);
        await wait(() => expect(settled).toBeGreaterThan(before));
        await host.stop();
      },
    };
  }

  it("reports runs left unstarted, not retry backoff, fresh resumes, or waits on the bot's own earlier run", async () => {
    const now = Date.now();
    const computer = await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scopeKey: `queue-age-${randomUUID()}`,
        homeKey: `queue-age-${randomUUID()}`,
        kind: "fake",
      },
    });
    await system.bot.update({ where: { id: identity.botId }, data: { computerId: computer.id } });
    const owner = await createRun({ status: "running" });
    const retry = await createRun({ wakeAt: new Date(now - 5_000) });
    const delayed = await createRun({ wakeAt: new Date(now - 45_000) });
    await system.run.updateMany({
      where: { id: { in: [retry.id, delayed.id] } },
      data: { createdAt: new Date(now - 3_600_000), updatedAt: new Date(now - 3_600_000) },
    });
    const resumed = await createRun();
    await system.run.update({
      where: { id: resumed.id },
      data: { createdAt: new Date(now - 3_600_000) },
    });
    const lease = await system.computerExecutionLease.create({
      data: {
        computerId: computer.id,
        botId: identity.botId,
        runId: owner.id,
        expiresAt: new Date(now + 60_000),
      },
    });
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const realtime = new InMemoryRealtimeFanout();
    const host = () => new RunWorkerHost(db.prisma, realtime, new RunStarter(realtime));
    const waitingOnBot = host();
    const handoff = host();
    const unblocked = host();
    const checks = queueCheckRuns();
    try {
      // Waiting for the bot's own earlier run is expected, not a failure to start.
      await checks.run(waitingOnBot);
      expect(sink.events.some((event) => event.message === "run.queue_delayed")).toBe(false);

      // A release moments ago is the handoff to the bot's next run.
      await system.computerExecutionLease.update({
        where: { id: lease.id },
        data: { expiresAt: new Date(0) },
      });
      await checks.run(handoff);
      expect(sink.events.some((event) => event.message === "run.queue_delayed")).toBe(false);

      await system.computerExecutionLease.update({
        where: { id: lease.id },
        data: { updatedAt: new Date(now - 60_000) },
      });
      await unblocked.start({} as BackgroundJobHandlers);
      await wait(() =>
        expect(sink.events.some((event) => event.message === "run.queue_delayed")).toBe(true),
      );
      const warning = sink.events.find((event) => event.message === "run.queue_delayed")!;
      expect(warning.level).toBe("error");
      expect(warning["queue.delayed_runs"]).toBe(1);
      expect(warning["queue.oldest_run_id"]).toBe(delayed.id);
      expect(warning["queue.oldest_wait_ms"]).toBeGreaterThanOrEqual(45_000);
      expect(warning["queue.oldest_wait_ms"]).toBeLessThan(60_000);
    } finally {
      checks.spy.mockRestore();
      await waitingOnBot.stop();
      await handoff.stop();
      await unblocked.stop();
      installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
      await system.run.updateMany({
        where: { id: { in: [owner.id, retry.id, delayed.id, resumed.id] } },
        data: { status: "cancelled" },
      });
      await system.computerExecutionLease.delete({ where: { id: lease.id } });
    }
  });

  it("does not report a run waiting for its chat or for its member's own computer", async () => {
    const now = Date.now();
    // A member's own chat with a private bot: its own thread, and the member's own computer
    // beside the bot's.
    const memberThread = await system.thread.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        memberBotId: identity.botId,
        memberUserId: identity.userId,
      },
    });
    const memberComputer = await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scope: "member",
        memberBotId: identity.botId,
        scopeKey: memberComputerScopeKey(identity.botId, identity.userId),
        homeKey: `member-chat-${randomUUID()}`,
        kind: "fake",
      },
    });
    const holder = await createRun({ status: "waiting_takeover", threadId: memberThread.id });
    await system.run.update({
      where: { id: holder.id },
      data: { startedAt: new Date(now - 60_000) },
    });
    const waiter = await createRun({ trigger: "bot_message", threadId: memberThread.id });
    const due = async () =>
      system.run.update({
        where: { id: waiter.id },
        data: {
          status: "queued",
          startedAt: null,
          wakeAt: null,
          updatedAt: new Date(now - 45_000),
        },
      });
    await system.run.update({
      where: { id: waiter.id },
      data: { createdAt: new Date(now - 3_600_000) },
    });
    await due();
    const lease = await system.computerExecutionLease.create({
      data: {
        computerId: memberComputer.id,
        botId: identity.botId,
        runId: holder.id,
        expiresAt: new Date(now + 60_000),
      },
    });
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    const realtime = new InMemoryRealtimeFanout();
    const checks = queueCheckRuns();
    const checkOnce = async () => {
      await due();
      await checks.run(new RunWorkerHost(db.prisma, realtime, new RunStarter(realtime)));
    };
    const reported = () => sink.events.some((event) => event.message === "run.queue_delayed");
    try {
      // The run holding the chat holds the member's computer too.
      await checkOnce();
      expect(reported()).toBe(false);

      // The chat is free, but the earlier run still holds the member's own computer.
      await system.run.update({ where: { id: holder.id }, data: { status: "cancelled" } });
      await checkOnce();
      expect(reported()).toBe(false);

      // The computer is free, but the run holding the chat still is not.
      await system.run.update({ where: { id: holder.id }, data: { status: "waiting_takeover" } });
      await system.computerExecutionLease.delete({ where: { id: lease.id } });
      await checkOnce();
      expect(reported()).toBe(false);

      // Nothing holds it, so the late start is reported.
      await system.run.update({ where: { id: holder.id }, data: { status: "cancelled" } });
      const unblocked = new RunWorkerHost(db.prisma, realtime, new RunStarter(realtime));
      await unblocked.start({} as BackgroundJobHandlers);
      await wait(() => expect(reported()).toBe(true));
      const warning = sink.events.find((event) => event.message === "run.queue_delayed")!;
      expect(warning["queue.delayed_runs"]).toBe(1);
      expect(warning["queue.oldest_run_id"]).toBe(waiter.id);
      await unblocked.stop();
    } finally {
      checks.spy.mockRestore();
      installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
      await system.run.updateMany({
        where: { id: { in: [holder.id, waiter.id] } },
        data: { status: "cancelled" },
      });
      await system.computerExecutionLease.deleteMany({ where: { computerId: memberComputer.id } });
      await system.computer.delete({ where: { id: memberComputer.id } });
      await system.thread.delete({ where: { id: memberThread.id } });
    }
  });

  it("starts model work while a normal computer lease is busy", async () => {
    const computer = await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scopeKey: `dispatch-busy-${randomUUID()}`,
        homeKey: `dispatch-busy-${randomUUID()}`,
        kind: "fake",
      },
    });
    const bot = await system.bot.update({
      where: { id: identity.botId },
      data: { computerId: computer.id },
    });
    const blocked = await createRun();
    const owner = await createRun();
    await system.run.update({
      where: { id: blocked.id },
      data: { createdAt: new Date(0), updatedAt: new Date(0) },
    });
    const lease = await system.computerExecutionLease.create({
      data: {
        computerId: computer.id,
        botId: bot.id,
        runId: owner.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const realtime = new InMemoryRealtimeFanout();
    const host = new RunWorkerHost(db.prisma, realtime, new RunStarter(realtime), {
      intervalMs: 25,
      batchSize: 1,
    });
    const entered: string[] = [];
    try {
      await host.start({
        "run.continue": async ({ runId }) => {
          entered.push(runId);
          await system.run.update({ where: { id: runId }, data: { status: "completed" } });
        },
      } as BackgroundJobHandlers);
      await wait(() => expect(entered).toEqual(expect.arrayContaining([owner.id, blocked.id])));
      // Dispatch does not claim or steal the computer; the executor waits on first use.
      expect(
        await system.computerExecutionLease.findUniqueOrThrow({ where: { id: lease.id } }),
      ).toMatchObject({ runId: owner.id, expiresAt: lease.expiresAt });
    } finally {
      await host.stop();
      await system.computerExecutionLease.delete({ where: { id: lease.id } });
    }
  });

  it("ends an untaken takeover wait so chat work for its bot can start", async () => {
    const computer = await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scopeKey: `dispatch-takeover-${randomUUID()}`,
        homeKey: `dispatch-takeover-${randomUUID()}`,
        kind: "fake",
      },
    });
    const bot = await system.bot.update({
      where: { id: identity.botId },
      data: { computerId: computer.id },
    });
    const waiting = await createRun({ status: "waiting_takeover" });
    const lease = await system.computerExecutionLease.create({
      data: {
        computerId: computer.id,
        botId: bot.id,
        runId: waiting.id,
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      },
    });
    const reply = await createRun();
    const peer = await createRun({ trigger: "bot_message" });
    const routine = await createRun({ trigger: "routine" });
    const fanout = new InMemoryRealtimeFanout();
    const host = new RunWorkerHost(db.prisma, fanout, new RunStarter(fanout), { intervalMs: 25 });
    const entered: string[] = [];
    try {
      await host.start({
        "run.continue": async ({ runId }) => {
          entered.push(runId);
          await system.run.update({ where: { id: runId }, data: { status: "completed" } });
        },
      } as BackgroundJobHandlers);
      await wait(() => expect(entered).toEqual(expect.arrayContaining([reply.id, peer.id])));
      expect(entered).not.toContain(waiting.id);
      expect(await system.run.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject({
        status: "cancelled",
        error: stuckWorkStatusMessage("waiting_takeover"),
      });
      expect(
        await system.message.count({
          where: {
            threadId: identity.threadId,
            runId: null,
            role: "system",
          },
        }),
      ).toBe(1);
    } finally {
      await host.stop();
      await system.run.updateMany({
        where: { id: { in: [waiting.id, reply.id, peer.id, routine.id] } },
        data: { status: "cancelled" },
      });
      await system.computerExecutionLease.delete({ where: { id: lease.id } });
    }
  });

  it("leaves chat work queued behind a takeover the user is on the screen for", async () => {
    const computer = await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scopeKey: `dispatch-held-${randomUUID()}`,
        homeKey: `dispatch-held-${randomUUID()}`,
        kind: "fake",
      },
    });
    const bot = await system.bot.update({
      where: { id: identity.botId },
      data: { computerId: computer.id },
    });
    const waiting = await createRun({ status: "waiting_takeover" });
    await system.computer.update({
      where: { id: computer.id },
      data: {
        controlHolder: "user",
        controlBotId: bot.id,
        controlLeaseId: randomUUID(),
        controlLeaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const lease = await system.computerExecutionLease.create({
      data: {
        computerId: computer.id,
        botId: bot.id,
        runId: waiting.id,
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      },
    });
    const reply = await createRun();
    // Another bot's run shares the reply's scan; once it starts, that scan has decided the wait.
    const other = await system.bot.create({
      data: { spaceId: identity.spaceId, userId: identity.userId, name: "Other", color: "test" },
    });
    const sentinel = await system.run.update({
      where: { id: (await createRun()).id },
      data: { botId: other.id },
    });
    const fanout = new InMemoryRealtimeFanout();
    const host = new RunWorkerHost(db.prisma, fanout, new RunStarter(fanout), { intervalMs: 25 });
    const entered: string[] = [];
    try {
      await host.start({
        "run.continue": async ({ runId }) => {
          entered.push(runId);
          await system.run.update({ where: { id: runId }, data: { status: "completed" } });
        },
      } as BackgroundJobHandlers);
      await wait(() => expect(entered).toContain(sentinel.id));
      expect(entered).not.toContain(reply.id);
      expect(await system.run.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject({
        status: "waiting_takeover",
      });
    } finally {
      await host.stop();
      await system.run.updateMany({
        where: { id: { in: [waiting.id, reply.id, sentinel.id] } },
        data: { status: "cancelled" },
      });
      await system.computerExecutionLease.delete({ where: { id: lease.id } });
    }
  });

  it("frees a computer held for a takeover by a run that was deleted or ended", async () => {
    const computer = await system.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scopeKey: `dispatch-abandoned-${randomUUID()}`,
        homeKey: `dispatch-abandoned-${randomUUID()}`,
        kind: "fake",
      },
    });
    const bot = await system.bot.update({
      where: { id: identity.botId },
      data: { computerId: computer.id },
    });
    const otherBot = (name: string) =>
      system.bot.create({
        data: {
          spaceId: identity.spaceId,
          userId: identity.userId,
          name,
          color: "test",
          computerId: computer.id,
        },
      });
    const ended = await otherBot("Ended");
    const booting = await otherBot("Booting");
    const cancelled = await system.run.update({
      where: { id: (await createRun({ status: "cancelled" })).id },
      data: { botId: ended.id },
    });
    const day = new Date(Date.now() + 24 * 60 * 60_000);
    // Leases name their run without a relation, so deleting the run leaves the hold behind.
    const orphan = await system.computerExecutionLease.create({
      data: {
        computerId: computer.id,
        botId: bot.id,
        runId: randomUUID(),
        fence: 4,
        expiresAt: day,
      },
    });
    const stale = await system.computerExecutionLease.create({
      data: { computerId: computer.id, botId: ended.id, runId: cancelled.id, expiresAt: day },
    });
    // A computer operation holds a short lease under an id that is not a run.
    const operation = await system.computerExecutionLease.create({
      data: {
        computerId: computer.id,
        botId: booting.id,
        runId: `boot:${randomUUID()}`,
        expiresAt: new Date(Date.now() + 5 * 60_000),
      },
    });
    const reply = await createRun();
    const endedReply = await system.run.update({
      where: { id: (await createRun()).id },
      data: { botId: ended.id },
    });
    const bootingReply = await system.run.update({
      where: { id: (await createRun()).id },
      data: { botId: booting.id },
    });
    const fanout = new InMemoryRealtimeFanout();
    const host = new RunWorkerHost(db.prisma, fanout, new RunStarter(fanout), { intervalMs: 25 });
    const entered: string[] = [];
    try {
      await host.start({
        "run.continue": async ({ runId }) => {
          entered.push(runId);
          await system.run.update({ where: { id: runId }, data: { status: "completed" } });
        },
      } as BackgroundJobHandlers);
      await wait(() => expect(entered).toEqual(expect.arrayContaining([reply.id, endedReply.id])));
      await wait(() => expect(entered).toContain(bootingReply.id));
      // Expired as tombstones, so the next lease on each still raises the fence.
      expect(
        await system.computerExecutionLease.findUniqueOrThrow({ where: { id: orphan.id } }),
      ).toMatchObject({ fence: 4, expiresAt: new Date(0) });
      expect(
        await system.computerExecutionLease.findUniqueOrThrow({ where: { id: stale.id } }),
      ).toMatchObject({ expiresAt: new Date(0) });
      expect(
        await system.computerExecutionLease.findUniqueOrThrow({ where: { id: operation.id } }),
      ).toMatchObject({ expiresAt: operation.expiresAt });
    } finally {
      await host.stop();
      await system.run.updateMany({
        where: { id: { in: [reply.id, endedReply.id, bootingReply.id] } },
        data: { status: "cancelled" },
      });
      await system.computerExecutionLease.deleteMany({
        where: { id: { in: [orphan.id, stale.id, operation.id] } },
      });
    }
  });

  it("recovers an unnotified commit, deduplicates competing workers and drains active runs", async () => {
    const run = await createRun();
    const realtime = new InMemoryRealtimeFanout();
    const scheduler = background();
    const publisher = new RunJobPublisher(db.prisma, scheduler, new RunStarter(realtime));
    const hosts = [
      new RunWorkerHost(db.prisma, realtime, new RunStarter(realtime), { intervalMs: 25 }),
      new RunWorkerHost(db.prisma, realtime, new RunStarter(realtime), { intervalMs: 25 }),
    ];
    const claims: string[] = [];
    const pending = deferred();
    const handlers = {
      "run.continue": async ({ runId }, execution) => {
        if (runId !== run.id) return;
        await runAsTenant(identity, async () => {
          const claimed = await db.prisma.run.updateMany({
            where: { id: runId, status: "queued", leaseFence: 0 },
            data: {
              status: "running",
              leaseFence: 1,
              leaseExpiresAt: new Date(Date.now() + 60_000),
            },
          });
          if (!claimed.count) return;
          claims.push(runId);
          execution!.onRunStarted();
          await pending.promise;
          await db.prisma.run.update({ where: { id: runId }, data: { status: "completed" } });
        });
      },
    } as BackgroundJobHandlers;
    try {
      await Promise.all(hosts.map((host) => host.start(handlers)));
      await wait(() => expect(claims).toEqual([run.id]));
      await runAsTenant(identity, () => publisher.enqueue(runContinueJob(run.id)));
      await runAsTenant(identity, () => publisher.cancel(`run:${run.id}`));
      expect(scheduler.enqueue).not.toHaveBeenCalled();
      expect(scheduler.cancel).not.toHaveBeenCalled();
      let stopped = false;
      const stopping = Promise.all(hosts.map((host) => host.stop())).then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      pending.resolve();
      await stopping;
      expect(claims).toEqual([run.id]);
    } finally {
      pending.resolve();
      await Promise.all(hosts.map((host) => host.stop()));
    }
  });

  it("keeps a quota wait through duplicate deliveries until the sender switches models", async () => {
    const run = await createRun();
    const starter = new RunStarter(new InMemoryRealtimeFanout());
    const jobs = new RunJobPublisher(system, background(), starter);
    const deps = {
      prisma: system,
      jobs,
      events: createThreadEvents(system),
    } as unknown as ExecutorDeps;
    const read = () => system.run.findUniqueOrThrow({ where: { id: run.id } });
    try {
      const first = await claimRun(deps, run, "worker");
      const bot = await system.bot.findUniqueOrThrow({ where: { id: run.botId } });
      const due = new Date(Date.now() + 7200000);
      expect(
        await requeueInterruptedRun(deps, run.id, "worker", first!.fence, due, { ...run, bot }),
      ).toBe(true);
      await jobs.enqueue(runContinueJob(run.id));
      await resumeQuotaWait(deps, { ...identity, userId: randomUUID() }, run.botId);
      expect((await read()).wakeAt).toEqual(due);
      expect(await claimRun(deps, await read(), "early")).toBeUndefined();
      await runAsTenant(identity, () =>
        resumeQuotaWait({ prisma: db.prisma, jobs }, identity, run.botId),
      );
      expect((await claimRun(deps, await read(), "next"))?.fence).toBeGreaterThan(first!.fence);
    } finally {
      await starter.stop();
      await system.run.update({ where: { id: run.id }, data: { status: "completed" } });
    }
  });

  it("resumes immediately if the sender switched models while saving the turn", async () => {
    const run = await createRun();
    const bot = await system.bot.findUniqueOrThrow({ where: { id: run.botId } });
    const enqueue = vi.fn(async () => undefined);
    const deps = {
      prisma: system,
      jobs: { enqueue },
      events: createThreadEvents(system),
    } as unknown as ExecutorDeps;
    try {
      const first = await claimRun(deps, run, "worker");
      await system.bot.update({ where: { id: bot.id }, data: { modelId: "replacement" } });
      await resumeQuotaWait(deps, identity, bot.id);
      const due = new Date(Date.now() + 7_200_000);
      expect(
        await requeueInterruptedRun(deps, run.id, "worker", first!.fence, due, { ...run, bot }),
      ).toBe(true);
      const ready = await system.run.findUniqueOrThrow({ where: { id: run.id } });
      expect(ready.checkpoint).toBeNull();
      expect(ready.wakeAt!.getTime()).toBeLessThanOrEqual(Date.now());
      expect(await system.event.count({ where: { runId: run.id, type: "thread.progress" } })).toBe(
        0,
      );
      expect((await claimRun(deps, ready, "next"))?.fence).toBeGreaterThan(first!.fence);
    } finally {
      await system.bot.update({ where: { id: bot.id }, data: { modelId: bot.modelId } });
      await system.run.update({ where: { id: run.id }, data: { status: "completed" } });
    }
  });

  it("preserves delayed retries, recovers expired leases, and only resumes human waits after an explicit wake", async () => {
    const due = new Date(Date.now() + 60_000);
    const delayed = await createRun({ wakeAt: due });
    const expired = await createRun({ status: "running", leaseExpiresAt: new Date(0) });
    const waiting = await createRun({ status: "waiting_input" });
    const realtime = new InMemoryRealtimeFanout();
    vi.spyOn(realtime, "publish").mockRejectedValue(new Error("fixture notification lost"));
    const starter = new RunStarter(realtime);
    const publisher = new RunJobPublisher(db.prisma, background(), starter);
    const host = new RunWorkerHost(db.prisma, realtime, starter, { intervalMs: 25 });
    const entered: string[] = [];
    const rejected: string[] = [];
    const claimDeps = { prisma: system } as unknown as ExecutorDeps;
    const handlers = {
      "run.continue": async ({ runId }) => {
        const row = await system.run.findUnique({ where: { id: runId } });
        if (!row) return;
        const claimed = await claimRun(claimDeps, row, "wakeup-test-worker");
        if (!claimed) {
          rejected.push(runId);
          return;
        }
        entered.push(runId);
        await system.run.update({ where: { id: runId }, data: { status: "completed" } });
      },
    } as BackgroundJobHandlers;
    try {
      await runAsTenant(identity, () =>
        publisher.enqueue({ ...runContinueJob(delayed.id), keepExisting: true }),
      );
      expect((await system.run.findUniqueOrThrow({ where: { id: delayed.id } })).wakeAt).toEqual(
        due,
      );
      await host.start(handlers);
      await wait(() => expect(entered).toContain(expired.id));
      expect(entered).not.toContain(waiting.id);
      expect(entered).not.toContain(delayed.id);
      await system.run.update({ where: { id: delayed.id }, data: { wakeAt: new Date(0) } });
      await runAsTenant(identity, () => publisher.enqueue(runContinueJob(waiting.id)));
      await wait(() => expect(entered).toContain(delayed.id));
      await wait(() => expect(rejected).toContain(waiting.id));
      expect(entered).not.toContain(waiting.id);
      expect(await system.run.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject({
        status: "waiting_input",
        wakeAt: null,
      });
      await system.run.update({ where: { id: waiting.id }, data: { status: "queued" } });
      await runAsTenant(identity, () => publisher.enqueue(runContinueJob(waiting.id)));
      await wait(() => expect(entered).toContain(waiting.id));
    } finally {
      await host.stop();
    }
  });

  it("releases the lease only when the setup failure is recorded", async () => {
    const run = await createRun();
    const enqueue = vi.fn(async () => undefined);
    const deps = { prisma: system, jobs: { enqueue } } as unknown as ExecutorDeps;
    const workerId = "worker";
    const { fence } = (await claimRun(deps, run, workerId))!;
    const attempt = await system.attempt.create({
      data: { runId: run.id, fence, status: "running" },
    });
    const retry = (id: string) =>
      retryRunSetup(
        deps,
        run,
        { id, workerId, fence },
        {
          dispatchHandedOff: true,
          heldForTakeover: false,
          leaseValid: true,
          resumeCheckpoint: null,
          secrets: [],
        },
        new Error("fixture failure"),
      );
    const read = () => system.run.findUniqueOrThrow({ where: { id: run.id } });
    await expect(retry("missing")).rejects.toMatchObject({ code: "P2025" });
    await expect(read()).resolves.toMatchObject({
      status: "running",
      leaseOwner: workerId,
      leaseFence: fence,
    });
    expect(enqueue).not.toHaveBeenCalled();
    await retry(attempt.id);
    await expect(read()).resolves.toMatchObject({ status: "queued", leaseOwner: null });
    await expect(
      system.attempt.findUniqueOrThrow({ where: { id: attempt.id } }),
    ).resolves.toMatchObject({
      status: "setup_failed",
      finishedAt: expect.any(Date),
      error: expect.any(String),
    });
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it("fences both stale writes after takeover (NoStaleFinalize, NoStaleRequeue)", async () => {
    const { initial, follow } = await modelGraph("run-lease");
    const first = follow(initial(), "ClaimRun(1)", "PromoteToRunning(1)");
    const takeover = follow(first, "ExpireLease", "ClaimRun(2)", "PromoteToRunning(2)");
    const deps = { prisma: system, jobs: { enqueue: vi.fn() } } as unknown as ExecutorDeps;
    for (const action of ["FinalizeRun(1)", "ShutdownRequeue(1)"]) {
      const run = await createRun();
      const lease = await claimRun(deps, run, "1");
      expect(lease?.fence).toBe(first.state.leaseFence);
      const attempt = await system.attempt.create({
        data: { runId: run.id, fence: lease!.fence, status: "running" },
      });
      const expired = await system.run.update({
        where: { id: run.id },
        data: { leaseExpiresAt: new Date(0) },
      });
      const next = await claimRun(deps, expired, "2");
      expect(next?.fence).toBe(takeover.state.leaseFence);
      const expected = follow(takeover, action).state;
      const result =
        action === "FinalizeRun(1)"
          ? await finalizeRun(system, {
              ...identity,
              runId: run.id,
              taskId: run.taskId,
              attemptId: attempt.id,
              leaseOwner: "1",
              leaseFence: lease!.fence,
              outcome: "completed",
              blocks: [],
            })
          : await requeueInterruptedRun(deps, run.id, "1", lease!.fence);
      expect(result, action).toBe(false);
      expect(await system.run.findUniqueOrThrow({ where: { id: run.id } }), action).toMatchObject({
        status: expected.status,
        leaseOwner: String(expected.leaseOwner),
        leaseFence: expected.leaseFence,
      });
    }
  });

  it("refuses an interrupted attempt's requeue after the same worker has reclaimed the run", async () => {
    const run = await createRun();
    const enqueue = vi.fn(async () => undefined);
    const deps = { prisma: system, jobs: { enqueue } } as unknown as ExecutorDeps;
    const worker = "worker";
    const first = await claimRun(deps, run, worker);
    const abandoned = await system.attempt.create({
      data: { runId: run.id, fence: first!.fence, status: "running" },
    });
    const expired = await system.run.update({
      where: { id: run.id },
      data: { leaseExpiresAt: new Date(0) },
    });
    const replacement = await claimRun(deps, expired, worker);
    expect(replacement?.fence).toBeGreaterThan(first!.fence);
    await expect(
      system.attempt.findUniqueOrThrow({ where: { id: abandoned.id } }),
    ).resolves.toMatchObject({
      status: "interrupted",
      finishedAt: expect.any(Date),
    });

    await expect(requeueInterruptedRun(deps, run.id, worker, first!.fence)).resolves.toBe(false);
    await expect(system.run.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({
      status: "running",
      leaseOwner: worker,
      leaseFence: replacement!.fence,
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each(["waiting_input", "waiting_takeover"] as const)(
    "refuses to claim a %s run until an explicit wake is due",
    async (status) => {
      const waiting = await createRun({ status });
      const deps = { prisma: system } as unknown as ExecutorDeps;

      await expect(claimRun(deps, waiting, "worker")).resolves.toBeUndefined();

      const due = await system.run.update({
        where: { id: waiting.id },
        data: { wakeAt: new Date(0) },
      });
      await expect(claimRun(deps, due, "worker")).resolves.toBeDefined();
    },
  );

  it("starts a run parked behind its bot's held computer when the computer is released, with no recovery scan", async () => {
    const bot = await system.bot.create({
      data: { spaceId: identity.spaceId, userId: identity.userId, name: "Parked", color: "ink" },
    });
    const holder = await createRun({ botId: bot.id, status: "running" });
    const parked = await createRun({ botId: bot.id });
    const starter = new RunStarter(new InMemoryRealtimeFanout());
    const deps = {
      prisma: system,
      jobs: new RunJobPublisher(system, background(), starter),
    } as unknown as ExecutorDeps;
    const entered: string[] = [];
    starter.attach({
      "run.continue": async ({ runId }) => {
        entered.push(runId);
      },
    } as BackgroundJobHandlers);
    try {
      const claimed = await claimRun(deps, parked, "worker");
      await requeueComputerRun(deps, parked.id, "worker", claimed!.fence, null, false, true);
      await startNextWaitingRun(deps, bot.id, holder.id);
      await wait(() => expect(entered).toEqual([parked.id]));
      const waiting = await system.run.findUniqueOrThrow({ where: { id: parked.id } });
      expect(await claimRun(deps, waiting, "worker")).toBeDefined();
    } finally {
      await starter.stop();
      await system.bot.delete({ where: { id: bot.id } });
    }
  });

  it("leaves a run due when its takeover was answered while it was still pausing", async () => {
    const run = await createRun({ status: "running" });
    await system.run.update({
      where: { id: run.id },
      data: { leaseOwner: "worker", leaseFence: 1, checkpoint: "takeover" },
    });
    const attempt = await system.attempt.create({
      data: { runId: run.id, fence: 1, status: "running" },
    });
    const paused = await runAsSystem("takeover pause fixture", () =>
      createThreadEvents(db.prisma).pauseRunForTakeover({
        spaceId: identity.spaceId,
        threadId: identity.threadId,
        botId: identity.botId,
        runId: run.id,
        attemptId: attempt.id,
        leaseOwner: "worker",
        leaseFence: 1,
        reason: "fixture",
      }),
    );
    expect(paused).toEqual({ continuationRunId: run.id });
    const queued = await system.run.findUniqueOrThrow({ where: { id: run.id } });
    expect(queued.status).toBe("queued");
    expect(queued.wakeAt!.getTime()).toBeLessThanOrEqual(Date.now());
    await system.run.update({ where: { id: run.id }, data: { status: "completed" } });
  });

  it("commits first response timing with output, once across retries, and rolls both back on failure", async () => {
    const run = await createRun({ status: "running" });
    const input = {
      ...identity,
      runId: run.id,
      type: "thread.progress" as const,
      payload: { streaming: true, delta: "fixture reply" },
    };
    await expect(
      system.$transaction(async (tx) => {
        await appendEventInTransaction(tx, input);
        throw new Error("fixture rollback");
      }),
    ).rejects.toThrow("fixture rollback");
    expect(
      (await system.run.findUniqueOrThrow({ where: { id: run.id } })).firstResponseAt,
    ).toBeNull();
    await appendEvent(system, { ...input, payload: { activity: true, text: "fixture activity" } });
    expect(
      (await system.run.findUniqueOrThrow({ where: { id: run.id } })).firstResponseAt,
    ).toBeNull();
    const event = await appendEvent(system, input);
    const stamped = (await system.run.findUniqueOrThrow({ where: { id: run.id } })).firstResponseAt;
    expect(stamped?.toISOString()).toBe(event.createdAt);
    await system.run.update({ where: { id: run.id }, data: { leaseFence: 2 } });
    await appendEvent(system, input);
    expect((await system.run.findUniqueOrThrow({ where: { id: run.id } })).firstResponseAt).toEqual(
      stamped,
    );
    await system.run.update({ where: { id: run.id }, data: { status: "completed" } });
  });
  it("logs durable message-tool first response only for the winning commit", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      const run = await createRun({ status: "running" });
      const events = createThreadEvents(system);
      const committed = await system.$transaction((tx) =>
        appendEventInTransaction(tx, {
          ...identity,
          runId: run.id,
          type: "thread.message.created",
          payload: { role: "bot", blocks: [{ kind: "text", text: "fixture response" }] },
        }),
      );
      await events.notify(
        identity.threadId,
        committed.seq,
        committed.firstResponse ? run.id : undefined,
      );
      await events.append({
        ...identity,
        runId: run.id,
        type: "thread.progress",
        payload: { streaming: true, delta: "more fixture output" },
      });
      expect(sink.events.filter((event) => event.message === "run.first_response")).toEqual([
        expect.objectContaining({ "run.id": run.id, "run.first_response_ms": expect.any(Number) }),
      ]);
      await system.run.update({ where: { id: run.id }, data: { status: "completed" } });
    } finally {
      installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
    }
  });
  it("logs a final-only reply before its terminal timing record", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    try {
      const run = await createRun({ status: "running" });
      await system.run.update({
        where: { id: run.id },
        data: { leaseOwner: "fixture-worker", leaseFence: 1, startedAt: new Date() },
      });
      const attempt = await system.attempt.create({
        data: { runId: run.id, fence: 1, status: "running" },
      });
      await finalizeRun(system, {
        ...identity,
        runId: run.id,
        taskId: run.taskId,
        attemptId: attempt.id,
        leaseOwner: "fixture-worker",
        leaseFence: 1,
        outcome: "completed",
        blocks: [{ kind: "text", text: "fixture final-only reply" }],
      });
      expect(
        sink.events
          .filter((event) => ["run.first_response", "run.finished"].includes(event.message))
          .map((event) => event.message),
      ).toEqual(["run.first_response", "run.finished"]);
      expect(sink.events.find((event) => event.message === "run.finished")).toEqual(
        expect.objectContaining({
          "run.total_ms": expect.any(Number),
          "run.first_response_ms": expect.any(Number),
        }),
      );
    } finally {
      installLogger(createLogger({ service: "test", level: "off", sinks: [] }));
    }
  });
  it("preserves legacy retry instants when the migration session uses a non-UTC timezone", async () => {
    const run = await createRun();
    const legacy = new GraphileJobPublisher(db.pool);
    const due = new Date(Date.now() + 60_000);
    const migration = readFileSync(
      new URL(
        "../../../../db/prisma/migrations/20261023180000_run_dispatch_timing/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    try {
      await legacy.enqueue({ ...runContinueJob(run.id), availableAt: due });
      await system.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'America/New_York'");
        await tx.$executeRawUnsafe(
          migration.slice(
            migration.indexOf("DO $$"),
            migration.indexOf("END $$;") + "END $$;".length,
          ),
        );
      });
      expect((await system.run.findUniqueOrThrow({ where: { id: run.id } })).wakeAt).toEqual(due);
    } finally {
      await legacy.cancel(`run:${run.id}`);
      await legacy.close();
      await system.run.update({ where: { id: run.id }, data: { status: "completed" } });
    }
  });
});
