import { randomUUID } from "node:crypto";
import type { BackgroundJob } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  appendEvent,
  asSystem,
  createDb,
  createPendingSteeringRun,
  provisionMessagingIdentity,
  runAsSystem,
  SpaceDeletionInProgressError,
  sendUserMessage,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { McpEventClient } from "../../mcp/events/event-client.js";
import { McpOAuthBroker } from "../../mcp/oauth/mcp-oauth.js";
import { deleteSpentRoutine } from "../../routines/routine-end.js";
import { routineGroupThreadId } from "../../routines/routine-thread.js";
import { requireCurrentWatch, StaleWatch } from "../../routines/routine-watch-binding.js";
import { createRunExecutor } from "../executor/executor.js";
import { createJobReconciler } from "../wakeups/job-reconciler.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

describePostgres("routine tick prompt and model consistency (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  const address = `routine-prompt-${randomUUID()}@rakazo.test`;
  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const provisioned = await runAsSystem("routine prompt fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    const { userId, spaceId, botId, threadId } = provisioned;
    identity = { userId, spaceId, botId, threadId };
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

  it("rejects an edited watch even when the scheduled time stays the same", async () => {
    const due = new Date();
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "report",
        prompt: "Check reports",
        crons: [],
        active: true,
        nextRunAt: due,
        watch: { kind: "command", command: "report" },
      },
    });
    try {
      await requireCurrentWatch(system, routine, due);
      await system.routine.update({
        where: { id: routine.id },
        data: { watch: { kind: "files", paths: ["inbox"] } },
      });
      await expect(requireCurrentWatch(system, routine, due)).rejects.toThrow(StaleWatch);
    } finally {
      await system.routine.delete({ where: { id: routine.id } });
    }
  });

  it("picks a group thread only while the group is live and the bot is in it", async () => {
    const { userId, spaceId, botId } = identity;
    const other = await system.bot.create({
      data: { spaceId, userId, name: "Other", color: "#000000" },
    });
    const group = await system.chatGroup.create({
      data: {
        spaceId,
        userId,
        name: "Team",
        members: { create: [{ botId }, { botId: other.id }] },
      },
    });
    const thread = await system.thread.create({ data: { spaceId, userId, groupId: group.id } });
    const routine = { spaceId, threadId: thread.id };
    await expect(routineGroupThreadId(system, routine, botId)).resolves.toBe(thread.id);
    await expect(
      routineGroupThreadId(system, { spaceId, threadId: identity.threadId }, botId),
    ).resolves.toBe(identity.threadId);
    await expect(
      routineGroupThreadId(system, { spaceId, threadId: null }, botId),
    ).resolves.toBeNull();
    await system.chatGroupMember.deleteMany({ where: { groupId: group.id, botId } });
    await expect(routineGroupThreadId(system, routine, botId)).resolves.toBeNull();
    await system.chatGroupMember.create({ data: { groupId: group.id, botId } });
    await system.chatGroup.update({ where: { id: group.id }, data: { archivedAt: new Date() } });
    await expect(routineGroupThreadId(system, routine, botId)).resolves.toBeNull();
    await system.chatGroup.delete({ where: { id: group.id } });
    await system.bot.delete({ where: { id: other.id } });
  });

  it("runs the prompt that was saved with the model it claims", async () => {
    const dueAt = new Date(Date.now() - 60_000);
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "report",
        prompt: "OLD recipient",
        crons: ["* * * * *"],
        active: true,
        nextRunAt: dueAt,
        modelProvider: "prov-a",
        modelId: "model-A",
      },
    });
    // The editor changes the prompt and the model but leaves nextRunAt alone,
    // so the tick's claim still matches; it must not pair the old prompt with
    // the new model. The edit lands right before the claim, after the tick
    // has already read the routine.
    const realTransaction = system.$transaction.bind(system);
    let editBeforeClaim: (() => Promise<unknown>) | null = async () => {
      await system.routine.update({
        where: { id: routine.id },
        data: { prompt: "CORRECTED recipient", modelProvider: "prov-b", modelId: "model-B" },
      });
    };
    const hooked = Object.create(system) as PrismaClient;
    hooked.$transaction = ((
      fn: Parameters<typeof realTransaction>[0],
      options?: Parameters<typeof realTransaction>[1],
    ) => {
      const edit = editBeforeClaim;
      editBeforeClaim = null;
      return (edit ? edit() : Promise.resolve()).then(() => realTransaction(fn, options));
    }) as PrismaClient["$transaction"];
    const executor = createRunExecutor({
      prisma: hooked,
      jobs: {
        enqueue: async () => undefined,
        cancel: async () => undefined,
        close: async () => undefined,
      },
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: async () => undefined,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);

    await executor.wakeRoutine(routine.id, dueAt.toISOString());

    const run = await system.run.findFirstOrThrow({ where: { routineId: routine.id } });
    const task = await system.task.findUniqueOrThrow({ where: { id: run.taskId } });
    expect(task.prompt).toContain("CORRECTED");
    expect(task.routinePromptPluginFree).toBe(true);
    expect(run).toMatchObject({ modelProvider: "prov-b", modelId: "model-B", modelPinned: true });
  });

  it("commits an MCP event cursor with its routine run and ignores replayed events", async () => {
    const { spaceId, userId } = identity;
    const server = await system.mcpServer.create({
      data: {
        spaceId,
        userId,
        name: "Build events",
        slug: "build-events",
        endpoint: "https://events.example.test/mcp",
        transport: "streamable_http",
        allBots: true,
      },
    });
    const name = "build.completed";
    const watch = { kind: "mcp", mcpEvent: { serverId: server.id, name, arguments: {} } };
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "Build report",
        prompt: "Summarize the build",
        crons: [],
        active: true,
        watch,
      },
    });
    const cursors: unknown[] = [];
    const mcpEvents = new McpEventClient(
      system,
      {} as never,
      new McpOAuthBroker(system, {} as never),
      {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
        fetch: async (_url, init) => {
          const { method, params } = JSON.parse(Buffer.from(init?.body as ArrayBuffer).toString());
          const response = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
          if (method === "server/discover") {
            return response({
              capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
            });
          }
          if (method === "events/list") {
            return response({
              resultType: "complete",
              events: [{ name, inputSchema: { type: "object" }, delivery: ["poll"] }],
            });
          }
          expect(method).toBe("events/poll");
          cursors.push(params.cursor);
          return response({
            resultType: "complete",
            cursor: `cursor-${cursors.length}`,
            hasMore: false,
            events:
              params.cursor === null
                ? []
                : [
                    {
                      eventId: "same-event",
                      name,
                      timestamp: "2026-11-29T09:00:00Z",
                      data: { result: "passed" },
                    },
                  ],
          });
        },
      },
    );
    const executor = createRunExecutor({
      prisma: system,
      mcpEvents,
      jobs: { enqueue: async () => undefined, cancel: async () => undefined },
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: async () => undefined,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    const tick = async (index: number) => {
      const due = new Date(Date.now() - (5 - index) * 60_000);
      await system.routine.update({ where: { id: routine.id }, data: { nextRunAt: due } });
      await executor.wakeRoutine(routine.id, due.toISOString());
    };
    await tick(1);
    expect(await system.run.count({ where: { routineId: routine.id } })).toBe(0);
    await tick(2);
    await tick(3);
    const runs = await system.run.findMany({
      where: { routineId: routine.id },
      include: { task: true },
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.task.prompt).toContain("passed");
    expect(cursors).toEqual([null, "cursor-1", "cursor-2"]);
    expect(await system.routine.findUniqueOrThrow({ where: { id: routine.id } })).toMatchObject({
      watchState: { outcome: "unchanged", mcp: { cursor: "cursor-3" } },
    });
  });

  it.each([true, false])(
    "drops a check whose description was edited meanwhile, answered %s, and judges the change anew",
    async (fitsOld) => {
      const due = new Date();
      const watch = (description: string) => ({
        kind: "tool",
        tool: "list_tickets",
        args: {},
        track: ["id"],
        filter: { description },
      });
      const routine = await system.routine.create({
        data: {
          ...identity,
          name: "Tickets",
          prompt: "Answer the ticket",
          crons: [],
          active: true,
          nextRunAt: due,
          watch: watch("old words"),
        },
      });
      const items: { id: number; title: string }[] = [];
      const asked: string[] = [];
      const enqueue = vi.fn(async () => undefined);
      const executor = createRunExecutor({
        prisma: system,
        connector: {
          discoverTools: async () => [
            { name: "list_tickets", readOnly: true, description: "List", inputSchema: {} },
          ],
          execute: async function* () {
            yield { type: "result", data: { items } };
          },
        },
        eventJudge: {
          fits: async ({ description }: { description: string }) => {
            asked.push(description);
            if (description === "new words") return !fitsOld;
            await system.routine.update({
              where: { id: routine.id },
              data: { watch: watch("new words") },
            });
            return fitsOld;
          },
        },
        jobs: { enqueue, cancel: async () => undefined },
        events: {
          append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
          notify: async () => undefined,
        },
      } as unknown as Parameters<typeof createRunExecutor>[0]);
      const tick = async () => {
        await system.routine.update({ where: { id: routine.id }, data: { nextRunAt: due } });
        await executor.wakeRoutine(routine.id, due.toISOString());
        return system.routine.findUniqueOrThrow({ where: { id: routine.id } });
      };
      const runs = () => system.run.count({ where: { routineId: routine.id } });
      const { watchState: baseline } = await tick();
      items.push({ id: 1, title: "Torn sleeve" });
      enqueue.mockClear();

      // The old answer neither starts the routine nor marks the change as seen.
      expect(await tick()).toMatchObject({ watchState: baseline, nextRunAt: due });
      expect(await runs()).toBe(0);
      expect(enqueue).not.toHaveBeenCalled();

      await tick();
      expect(asked).toEqual(["old words", "new words"]);
      expect(await runs()).toBe(fitsOld ? 0 : 1);
    },
  );

  it("holds the MCP assignment until the run transaction ends", async () => {
    const { spaceId, userId, botId } = identity;
    const server = await system.mcpServer.create({
      data: {
        spaceId,
        userId,
        name: "Scoped build events",
        slug: "scoped-build-events",
        endpoint: "https://events.example.test/mcp",
        transport: "streamable_http",
      },
    });
    const assignment = await system.botMcpServer.create({
      data: { spaceId, userId, botId, serverId: server.id },
    });
    const client = new McpEventClient(system, {} as never, new McpOAuthBroker(system, {} as never));
    const locked = deferred();
    const finish = deferred();
    const claim = system.$transaction(async (tx) => {
      expect(await client.stillAuthorized(tx, identity, server.id, server.revision)).toBe(true);
      locked.resolve();
      await finish.promise;
    });
    try {
      await Promise.race([locked.promise, claim]);
      await expect(system.$queryRaw`
        SELECT id FROM "bot_mcp_servers" WHERE id = ${assignment.id} FOR UPDATE NOWAIT
      `).rejects.toMatchObject({ meta: { driverAdapterError: { cause: { code: "55P03" } } } });
    } finally {
      finish.resolve();
      await claim;
    }
  });

  it("holds the organization membership that authorizes an MCP event run until commit", async () => {
    const { spaceId, botId } = identity;
    const { organizationId } = await system.space.findUniqueOrThrow({ where: { id: spaceId } });
    const userId = randomUUID();
    await system.user.create({
      data: { id: userId, name: "Routine owner", email: `${userId}@rakazo.test` },
    });
    try {
      const createdAt = new Date();
      const member = await system.member.create({
        data: { id: randomUUID(), organizationId, userId, role: "member", createdAt },
      });
      const server = await system.mcpServer.create({
        data: {
          organizationId,
          name: "Organization events",
          slug: "organization-events",
          endpoint: "https://events.example.test/mcp",
          transport: "streamable_http",
        },
      });
      await system.botMcpServer.create({ data: { spaceId, botId, userId, serverId: server.id } });
      const client = new McpEventClient(
        system,
        {} as never,
        new McpOAuthBroker(system, {} as never),
      );
      const locked = deferred();
      const finish = deferred();
      const claim = system.$transaction(async (tx) => {
        const allowed = await client.stillAuthorized(
          tx,
          { spaceId, botId, userId },
          server.id,
          server.revision,
        );
        expect(allowed).toBe(true);
        locked.resolve();
        await finish.promise;
      });
      try {
        await Promise.race([locked.promise, claim]);
        await expect(system.$queryRaw`
          SELECT id FROM "member" WHERE id = ${member.id} FOR NO KEY UPDATE NOWAIT
        `).rejects.toMatchObject({ meta: { driverAdapterError: { cause: { code: "55P03" } } } });
      } finally {
        finish.resolve();
        await claim;
      }
    } finally {
      await system.user.delete({ where: { id: userId } });
    }
  });

  it.each([false, true])(
    "discards a stale MCP poll after a filter-only edit (matching event: %s)",
    async (matched) => {
      const nextRunAt = new Date(Date.now() - 60_000);
      const watch = { kind: "mcp", mcpEvent: { serverId: "server-1", name: "build.completed" } };
      const routine = await system.routine.create({
        data: {
          ...identity,
          name: "Build",
          prompt: "Check",
          crons: [],
          active: true,
          watch,
          nextRunAt,
        },
      });
      const where = { id: routine.id };
      const replacement = { ...watch, filter: { contains: ["urgent"] } };
      const executor = createRunExecutor({
        prisma: system,
        mcpEvents: {
          poll: async () => {
            await system.routine.update({ where, data: { watch: replacement } });
            return {
              revision: 1,
              cursor: "next",
              truncated: false,
              nextPollMs: 0,
              events: matched
                ? [{ eventId: "one", timestamp: nextRunAt.toISOString(), data: "{}" }]
                : [],
            };
          },
          stillAuthorized: async () => true,
        },
      } as unknown as Parameters<typeof createRunExecutor>[0]);
      try {
        await executor.wakeRoutine(routine.id, nextRunAt.toISOString());
        expect(await system.routine.findUniqueOrThrow({ where })).toMatchObject({
          nextRunAt,
          watch: replacement,
          watchState: null,
        });
        expect(await system.run.count({ where: { routineId: routine.id } })).toBe(0);
      } finally {
        await system.routine.delete({ where });
      }
    },
  );

  it("leaves the MCP wakeup retryable when access changes during a poll", async () => {
    const due = new Date(Date.now() - 60_000);
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "Build report",
        prompt: "Summarize the build",
        crons: [],
        active: true,
        watch: { kind: "mcp", mcpEvent: { serverId: "server-1", name: "build.completed" } },
        nextRunAt: due,
      },
    });
    const executor = createRunExecutor({
      prisma: system,
      mcpEvents: {
        poll: async () => ({
          revision: 1,
          cursor: "next",
          truncated: false,
          nextPollMs: 0,
          events: [{ eventId: "one", timestamp: due.toISOString(), data: "{}" }],
        }),
        stillAuthorized: async () => false,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    await expect(executor.wakeRoutine(routine.id, due.toISOString())).rejects.toThrow(
      "MCP event access changed during the routine check.",
    );
    expect(await system.run.count({ where: { routineId: routine.id } })).toBe(0);
    expect(await system.routine.findUniqueOrThrow({ where: { id: routine.id } })).toMatchObject({
      nextRunAt: due,
      watchState: null,
    });
  });

  it("deletes only a spent routine and keeps its run history", async () => {
    const spent = { crons: ["@once"], active: false, nextRunAt: null, lastRunAt: new Date() };
    const create = (data: Partial<Prisma.RoutineUncheckedCreateInput>) =>
      system.routine.create({
        data: { ...identity, name: "reminder", prompt: "remind me", ...spent, ...data },
      });
    const [done, rescheduled, recurring, webhook, busy, paused, ended, pausedPastEnd] =
      await Promise.all([
        create({}),
        create({ active: true, nextRunAt: new Date(Date.now() + 60 * 60_000) }),
        create({ crons: ["0 9 * * *"] }),
        create({ subscriptions: [{ kind: "webhook" }] }),
        create({}),
        create({ lastRunAt: null }),
        create({ crons: ["0 9 * * *"], active: true, endsAt: new Date(Date.now() - 60_000) }),
        create({ crons: ["0 9 * * *"], endsAt: new Date(Date.now() - 60_000) }),
      ]);
    const task = await system.task.create({
      data: { ...identity, prompt: "remind me", status: "completed" },
    });
    const runFor = (routineId: string, status: string) =>
      system.run.create({
        data: { ...identity, taskId: task.id, status, trigger: "routine", routineId },
      });
    const finished = await runFor(done.id, "completed");
    await runFor(busy.id, "running");
    await runFor(paused.id, "completed");

    const published: string[] = [];
    const deps = {
      prisma: system,
      events: {
        notify: async () => undefined,
        publishSpaceChange: async (spaceId: string, kind: string) => {
          published.push(`${spaceId}:${kind}`);
        },
      },
    };
    const all = [done, rescheduled, recurring, webhook, busy, paused, ended, pausedPastEnd];
    for (const routine of all)
      await deleteSpentRoutine(deps, { ...identity, routineId: routine.id });

    const left = await system.routine.findMany({
      where: { id: { in: all.map((routine) => routine.id) } },
      select: { id: true },
    });
    expect(left.map((row) => row.id).sort()).toEqual(
      [rescheduled.id, recurring.id, webhook.id, busy.id, paused.id, pausedPastEnd.id].sort(),
    );
    expect(published).toEqual([`${identity.spaceId}:routines`, `${identity.spaceId}:routines`]);
    await expect(
      system.run.findUniqueOrThrow({ where: { id: finished.id }, select: { routineId: true } }),
    ).resolves.toEqual({ routineId: null });
  });

  it("runs no routine in a Space that is being deleted", async () => {
    const dueAt = new Date(Date.now() - 60_000);
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "report",
        prompt: "report",
        crons: ["* * * * *"],
        active: true,
        nextRunAt: dueAt,
      },
    });
    const executor = createRunExecutor({
      prisma: system,
      jobs: {
        enqueue: async () => undefined,
        cancel: async () => undefined,
        close: async () => undefined,
      },
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: async () => undefined,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    await system.space.update({
      where: { id: identity.spaceId },
      data: {
        deletingAt: new Date(),
        deletionClaimId: `organization-deletion:${identity.spaceId}`,
      },
    });
    try {
      await executor.wakeRoutine(routine.id, dueAt.toISOString());
    } finally {
      await system.space.update({
        where: { id: identity.spaceId },
        data: { deletingAt: null, deletionClaimId: null },
      });
    }

    await expect(system.run.count({ where: { routineId: routine.id } })).resolves.toBe(0);
  });

  it("neither retries a routine nor takes a message in a Space that is being deleted", async () => {
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "report",
        prompt: "report",
        crons: ["0 9 * * *"],
        active: true,
        nextRunAt: new Date(Date.now() + 24 * 60 * 60_000),
      },
    });
    const task = await system.task.create({
      data: { ...identity, prompt: "report", status: "failed" },
    });
    const failed = await system.run.create({
      data: {
        ...identity,
        taskId: task.id,
        status: "failed",
        trigger: "routine",
        routineId: routine.id,
      },
    });
    const enqueued: string[] = [];
    const executor = createRunExecutor({
      prisma: system,
      jobs: {
        enqueue: async (job: { name: string }) => {
          enqueued.push(job.name);
        },
        cancel: async () => undefined,
        close: async () => undefined,
      },
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: async () => undefined,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
    await system.space.update({
      where: { id: identity.spaceId },
      data: {
        deletingAt: new Date(),
        deletionClaimId: `organization-deletion:${identity.spaceId}:attempt`,
      },
    });
    let sent: Promise<unknown>;
    try {
      await executor.retryRoutineRun(failed.id);
      sent = sendUserMessage(system, {
        spaceId: identity.spaceId,
        threadId: identity.threadId,
        botId: identity.botId,
        userId: identity.userId,
        blocks: [{ kind: "text", text: "hello" }],
        prompt: "hello",
        trigger: "webhook",
      });
      await sent.catch(() => undefined);
    } finally {
      await system.space.update({
        where: { id: identity.spaceId },
        data: { deletingAt: null, deletionClaimId: null },
      });
    }

    expect({
      retries: await system.run.count({ where: { retryOfRunId: failed.id } }),
      messageRuns: await system.run.count({
        where: { threadId: identity.threadId, trigger: "webhook" },
      }),
      enqueued,
    }).toEqual({ retries: 0, messageRuns: 0, enqueued: [] });
    await expect(sent).rejects.toBeInstanceOf(SpaceDeletionInProgressError);
  });

  function testExecutor(enqueued: string[] = []) {
    return createRunExecutor({
      prisma: system,
      jobs: {
        enqueue: async (job: { name: string }) => {
          enqueued.push(job.name);
        },
        cancel: async () => undefined,
        close: async () => undefined,
      },
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: async () => undefined,
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
  }

  async function queuedRun(trigger: string) {
    const task = await system.task.create({
      data: { ...identity, prompt: trigger, status: "queued" },
    });
    return system.run.create({
      data: { ...identity, taskId: task.id, status: "queued", trigger },
    });
  }

  const claimed = {
    deletingAt: new Date(),
    deletionClaimId: `organization-deletion:${randomUUID()}:test`,
  };
  async function settle() {
    await system.space.update({
      where: { id: identity.spaceId },
      data: { deletingAt: null, deletionClaimId: null },
    });
    await system.run.updateMany({
      where: { threadId: identity.threadId, status: { in: ["queued", "leased", "running"] } },
      data: { status: "cancelled" },
    });
    await system.steeringMessage.deleteMany({ where: { botId: identity.botId } });
  }

  /**
   * Runs `work` while a deletion claim of the Space is written under the Space's lock but not yet
   * committed, the way claiming a Space for deletion does; the claim commits once `work` has had
   * time to read the Space.
   */
  async function duringUncommittedClaim<T>(work: () => Promise<T>) {
    const lockTaken = deferred();
    const released = deferred();
    const claim = system.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identity.spaceId}, 0))::text AS "lock"`;
        await tx.space.update({ where: { id: identity.spaceId }, data: claimed });
        lockTaken.resolve();
        await released.promise;
      },
      { timeout: 30_000 },
    );
    await lockTaken.promise;
    const outcome = work().then(
      () => null,
      (error: unknown) => error,
    );
    await new Promise((done) => setTimeout(done, 300));
    released.resolve();
    await claim;
    return outcome;
  }

  /** Opens a transaction that runs `hold`, then waits until `release` is called to commit. */
  function heldTransaction(hold: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    const holding = deferred();
    const released = deferred();
    const committed = system.$transaction(
      async (tx) => {
        await hold(tx);
        holding.resolve();
        await released.promise;
      },
      { timeout: 30_000 },
    );
    return { holding: holding.promise, release: released.resolve, committed };
  }

  const pause = () => new Promise((done) => setTimeout(done, 300));

  it("holds a follow-up while the Space is being deleted and recovers it when that is called off", async () => {
    // Earlier tests leave queued runs in the thread, and any live run holds the follow-up.
    await settle();
    const busy = await queuedRun("routine");
    try {
      // A webhook delivery waits behind the routine turn as steering.
      await sendUserMessage(system, {
        ...identity,
        blocks: [{ kind: "text", text: "held" }],
        prompt: "held",
        trigger: "webhook",
      });
      await system.space.update({ where: { id: identity.spaceId }, data: claimed });
      // The routine turn finishes while the organization deletion waits on billing.
      await system.run.update({ where: { id: busy.id }, data: { status: "cancelled" } });
      const followUp = await system.$transaction((tx) => createPendingSteeringRun(tx, identity));
      if (followUp) await testExecutor().continueRun(followUp, "worker-deleting");
      const held = followUp
        ? (await system.run.findUniqueOrThrow({ where: { id: followUp } })).status
        : null;

      // Billing cancellation fails and releases the claim; recovery starts the follow-up.
      await system.space.update({
        where: { id: identity.spaceId },
        data: { deletingAt: null, deletionClaimId: null },
      });
      const published: BackgroundJob[] = [];
      const jobs = {
        enqueue: async (job: BackgroundJob) => {
          published.push(job);
        },
        enqueueIn: async () => undefined,
        enqueueManyIn: async () => undefined,
        cancelIn: async () => undefined,
        cancel: async () => undefined,
        close: async () => undefined,
      };
      await runAsSystem("reconcile jobs", () =>
        createJobReconciler({ prisma: db.prisma, jobs }, { maxPagesPerPass: 1000 }).reconcileOnce(),
      );

      expect({
        held,
        recovered: published.some(
          (job) =>
            job.name === "run.continue" && (job.payload as { runId?: string }).runId === followUp,
        ),
      }).toEqual({ held: "queued", recovered: true });
    } finally {
      await settle();
    }
  });

  it("starts no run when the deletion claim commits while the lease waits for the run row", async () => {
    await settle();
    const queued = await queuedRun("user");
    try {
      const row = heldTransaction(
        (tx) => tx.$queryRaw`SELECT id FROM runs WHERE id = ${queued.id} FOR UPDATE`,
      );
      await row.holding;
      const claim = heldTransaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identity.spaceId}, 0))::text AS "lock"`;
        await tx.space.update({ where: { id: identity.spaceId }, data: claimed });
      });
      await claim.holding;
      const started = testExecutor()
        .continueRun(queued.id, "worker-racing")
        .catch(() => undefined);
      await pause();
      claim.release();
      await claim.committed;
      await pause();
      row.release();
      await row.committed;
      await started;

      expect((await system.run.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe(
        "queued",
      );
    } finally {
      await settle();
    }
  });

  it("keeps a transcript message that starts no run in a Space that is being deleted", async () => {
    await settle();
    try {
      await system.space.update({ where: { id: identity.spaceId }, data: claimed });
      await expect(
        sendUserMessage(system, {
          ...identity,
          blocks: [{ kind: "text", text: "mirrored" }],
          prompt: "mirrored",
          trigger: "messaging",
          createRun: false,
        }),
      ).resolves.toMatchObject({ runId: null });
    } finally {
      await settle();
    }
  });

  it("refuses a message when the deletion claim commits while the send is under way", async () => {
    try {
      const outcome = await duringUncommittedClaim(() =>
        sendUserMessage(system, {
          ...identity,
          blocks: [{ kind: "text", text: "racing" }],
          prompt: "racing",
          trigger: "webhook",
        }),
      );
      expect(outcome).toBeInstanceOf(SpaceDeletionInProgressError);
    } finally {
      await settle();
    }
  });

  it("neither retries nor wakes a routine when the deletion claim commits meanwhile", async () => {
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "report",
        prompt: "report",
        crons: ["0 9 * * *"],
        active: true,
        nextRunAt: new Date(Date.now() + 24 * 60 * 60_000),
      },
    });
    const task = await system.task.create({
      data: { ...identity, prompt: "report", status: "failed" },
    });
    const failed = await system.run.create({
      data: {
        ...identity,
        taskId: task.id,
        status: "failed",
        trigger: "routine",
        routineId: routine.id,
      },
    });
    const enqueued: string[] = [];
    try {
      await duringUncommittedClaim(() => testExecutor(enqueued).retryRoutineRun(failed.id));
      await settle();
      const dueAt = new Date(Date.now() - 60_000);
      await system.routine.update({ where: { id: routine.id }, data: { nextRunAt: dueAt } });
      await duringUncommittedClaim(() =>
        testExecutor(enqueued).wakeRoutine(routine.id, dueAt.toISOString()),
      );

      expect({
        runs: await system.run.count({
          where: { routineId: routine.id, id: { not: failed.id } },
        }),
        enqueued,
      }).toEqual({ runs: 0, enqueued: [] });
    } finally {
      await settle();
    }
  });
});
