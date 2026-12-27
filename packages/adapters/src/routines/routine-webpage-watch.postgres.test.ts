import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import {
  appendEvent,
  asSystem,
  createDb,
  createThreadMessage,
  Prisma,
  provisionMessagingIdentity,
  runAsSystem,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRunExecutor } from "../runs/executor/executor.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

const HIDDEN = "<p hidden>Alert</p>";
const SHOWN = "<p>Alert</p>";
const NOTICE =
  "Alerts routine: The web page shows no text now. It may only load in a browser. I'll keep checking.";

describePostgres("web page watches (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  let executor: ReturnType<typeof createRunExecutor>;
  const address = `webpage-watch-${randomUUID()}@rakazo.test`;
  let respond: () => Promise<string>;

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const { userId, spaceId, botId, threadId } = await runAsSystem("web page watch fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    identity = { userId, spaceId, botId, threadId };
    const nothing = async () => undefined;
    executor = createRunExecutor({
      prisma: system,
      jobs: { enqueue: nothing, enqueueIn: nothing, enqueueManyIn: nothing, cancel: nothing },
      events: {
        append: (input: Parameters<typeof appendEvent>[1]) => appendEvent(system, input),
        notify: nothing,
      },
      http: {
        fetch: async () =>
          new Response(await respond(), { headers: { "content-type": "text/html" } }),
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 as const }],
      },
    } as unknown as Parameters<typeof createRunExecutor>[0]);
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

  async function watch() {
    const { id } = await system.routine.create({
      data: {
        ...identity,
        name: "Alerts",
        prompt: "Tell me",
        crons: [],
        active: true,
        watch: { kind: "webpage", url: "https://example.com/alerts" },
      },
    });
    const since = new Date();
    return {
      id,
      row: () => system.routine.findUniqueOrThrow({ where: { id } }),
      runs: () => system.run.count({ where: { routineId: id } }),
      notices: async () =>
        (
          await system.message.findMany({
            where: { threadId: identity.threadId, role: "system", createdAt: { gte: since } },
          })
        ).map((message) => (message.blocks as { text: string }[])[0]!.text),
      /** Delivers one due check `times` times at once, as at-least-once jobs may. */
      check: async (page: string | (() => Promise<string>), times = 1) => {
        respond = typeof page === "string" ? async () => page : page;
        const dueAt = new Date(Date.now() - 1_000);
        await system.routine.update({ where: { id }, data: { nextRunAt: dueAt } });
        await Promise.all(
          Array.from({ length: times }, () => executor.wakeRoutine(id, dueAt.toISOString())),
        );
      },
    };
  }

  it("says once that a page shows no text and runs once when that changes", async () => {
    const alerts = await watch();
    // A chat message and an edit land while the checks are delivered.
    await Promise.all([
      alerts.check(HIDDEN, 8),
      createThreadMessage(system, {
        threadId: identity.threadId,
        role: "user",
        authorUserId: identity.userId,
        blocks: [{ kind: "text", text: "Hello" }],
      }),
      system.routine.update({ where: { id: alerts.id }, data: { prompt: "Tell me more" } }),
    ]);
    expect(await alerts.notices()).toEqual([NOTICE]);
    await alerts.check(HIDDEN);
    expect(await alerts.notices()).toEqual([NOTICE]);
    expect(await alerts.runs()).toBe(0);
    await alerts.check(SHOWN, 8);
    expect(await alerts.runs()).toBe(1);
    await alerts.check(HIDDEN, 8);
    expect(await alerts.runs()).toBe(2);
    expect(await alerts.notices()).toEqual([NOTICE, NOTICE]);
  });

  it.each([
    ["a quiet check", undefined],
    ["a check that starts a run", SHOWN],
  ])("holds no routine lock while %s waits for the chat", async (_name, before) => {
    const alerts = await watch();
    if (before) await alerts.check(before);
    let checked: Promise<void> | undefined;
    try {
      await system.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${identity.threadId} FOR NO KEY UPDATE`;
        const [holder] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
        checked = alerts.check(HIDDEN);
        await vi.waitFor(async () => {
          const [blocked] = await tx.$queryRaw<[{ waiting: boolean }]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity WHERE ${holder.pid} = ANY(pg_blocking_pids(pid))
            ) AS waiting`;
          expect(blocked.waiting).toBe(true);
        });
        // Anything that locks the chat before the routine must still get the routine.
        await tx.$queryRaw`SELECT id FROM routines WHERE id = ${alerts.id} FOR UPDATE NOWAIT`;
      });
    } finally {
      await checked;
    }
    expect(await alerts.notices()).toEqual([NOTICE]);
    expect(await alerts.runs()).toBe(before ? 1 : 0);
  });

  it("says and records nothing when the routine is paused during its check", async () => {
    const alerts = await watch();
    await alerts.check(async () => {
      await system.routine.update({
        where: { id: alerts.id },
        data: { active: false, nextRunAt: null },
      });
      return HIDDEN;
    });
    expect(await alerts.notices()).toEqual([]);
    expect(await alerts.row()).toMatchObject({ active: false, watchState: null });
  });

  it.each([
    ["finds nothing new", async () => HIDDEN],
    ["finds a change", async () => SHOWN],
    [
      "fails",
      async () => {
        throw new Error("offline");
      },
    ],
  ])("drops a check that %s when its page is replaced meanwhile", async (_name, respond) => {
    const alerts = await watch();
    await alerts.check(HIDDEN);
    const watching = { kind: "webpage", url: "https://example.com/other" };
    let edited: Awaited<ReturnType<typeof alerts.row>> | undefined;
    await alerts.check(async () => {
      edited = await system.routine.update({
        where: { id: alerts.id },
        data: { watch: watching, watchState: Prisma.DbNull },
      });
      return respond();
    });
    expect(await alerts.row()).toEqual(edited);
    expect(await alerts.runs()).toBe(0);
    expect(await alerts.notices()).toEqual([NOTICE]);
  });
});
