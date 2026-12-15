import { randomUUID } from "node:crypto";
import { InMemoryRealtimeFanout } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  bootstrapUserSpace,
  createDb,
  createRepos,
  installAuditEventStore,
  runAsSystem,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdminContext } from "./admin-command.js";
import { parseAdminArgs } from "./commands.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("the operator's space pause commands (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  const users: string[] = [];
  beforeAll(() => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    installAuditEventStore(system);
  });
  afterAll(async () => {
    installAuditEventStore(undefined);
    await system.user.deleteMany({ where: { id: { in: users } } });
    await db?.prisma.$disconnect();
    await db?.pool.end();
  });

  const realtime = new InMemoryRealtimeFanout();
  const admin = (...argv: string[]) =>
    runAsSystem("test an operator space command", () =>
      parseAdminArgs(argv)!.run({ prisma: system, realtime } as unknown as AdminContext),
    );

  async function space() {
    const id = randomUUID();
    users.push(id);
    const email = `${id}@example.test`;
    await system.user.create({ data: { id, email, name: "Fixture", emailVerified: true } });
    const { spaceId } = await bootstrapUserSpace(system, { id });
    const bot = await createRepos(system).createBot(
      { userId: id, spaceId, email, isDeploymentOwner: false },
      { name: "Helper", description: "", instructions: "", notifyOnFinish: false },
    );
    const thread = await system.thread.findFirstOrThrow({ where: { botId: bot.id } });
    const ids = { userId: id, spaceId, botId: bot.id, threadId: thread.id };
    const run = async (status: string) => {
      const task = await system.task.create({ data: { ...ids, prompt: "Draft it", status } });
      return system.run.create({ data: { ...ids, taskId: task.id, trigger: "chat", status } });
    };
    return { ids, run };
  }

  it("pauses a Space, stopping its runs and refusing new ones, and resumes it as it was", async () => {
    const paused = await space();
    const other = await space();
    const queued = await paused.run("queued");
    const waiting = await paused.run("waiting_input");
    const elsewhere = await other.run("queued");
    const routine = await system.routine.create({
      data: {
        ...paused.ids,
        name: "digest",
        prompt: "Summarize",
        crons: ["0 9 * * *"],
        active: true,
        nextRunAt: new Date(Date.now() + 3_600_000),
      },
    });
    const { spaceId } = paused.ids;
    const refresh = vi.fn();
    await realtime.subscribe(`organization-changes:${paused.ids.userId}`, refresh);

    const pause = await admin("space", "pause", spaceId);
    expect(refresh).toHaveBeenCalledOnce();
    expect(pause.json).toMatchObject({
      paused: true,
      changed: true,
      stoppedRuns: 2,
      activeRuns: 0,
    });
    expect(pause.text).toContain("Runs in progress were stopped.");
    const statuses = await system.run.findMany({
      where: { id: { in: [queued.id, waiting.id, elsewhere.id] } },
      select: { id: true, status: true },
    });
    expect(Object.fromEntries(statuses.map((row) => [row.id, row.status]))).toEqual({
      [queued.id]: "cancelled",
      [waiting.id]: "cancelled",
      [elsewhere.id]: "queued",
    });
    // Every trigger starts work by inserting a run, which the database refuses while paused.
    await expect(paused.run("queued")).rejects.toThrow("This space is paused");
    await expect(other.run("queued")).resolves.toMatchObject({ status: "queued" });

    const status = await admin("space", "status", spaceId);
    expect(status.json).toMatchObject({ paused: true, activeRuns: 0 });
    expect(status.text).toContain("No runs are active.");
    expect((await admin("space", "pause", spaceId)).json).toMatchObject({ changed: false });

    const resume = await admin("space", "resume", spaceId);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(resume.json).toMatchObject({ paused: false, changed: true });
    expect((await admin("space", "status", spaceId)).json).toMatchObject({ paused: false });
    await expect(paused.run("queued")).resolves.toMatchObject({ status: "queued" });
    expect(await system.routine.findUniqueOrThrow({ where: { id: routine.id } })).toMatchObject({
      active: true,
      nextRunAt: routine.nextRunAt,
      failurePausedAt: null,
    });

    const audit = await system.auditEvent.findMany({
      where: { targetId: spaceId, action: { in: ["space.paused", "space.resumed"] } },
      orderBy: { createdAt: "asc" },
    });
    expect(audit.map((event) => [event.action, event.actorType, event.actorLabel])).toEqual([
      ["space.paused", "system", "operator"],
      ["space.resumed", "system", "operator"],
    ]);
  });

  it("answers on resume a message that waited behind a run the pause stopped", async () => {
    const { ids, run } = await space();
    await run("running");
    const waiting = await system.message.create({
      data: {
        threadId: ids.threadId,
        seq: 1_000,
        role: "user",
        authorUserId: ids.userId,
        blocks: [{ kind: "text", text: "Also this" }],
      },
    });
    await system.steeringMessage.create({
      data: { messageId: waiting.id, botId: ids.botId, userId: ids.userId },
    });

    await admin("space", "pause", ids.spaceId);
    expect(await system.run.count({ where: { spaceId: ids.spaceId, status: "queued" } })).toBe(0);
    await admin("space", "resume", ids.spaceId);

    expect(await system.run.count({ where: { spaceId: ids.spaceId, status: "queued" } })).toBe(1);
  });

  it("says until when a stopped run's worker may still write", async () => {
    const { ids, run } = await space();
    const working = await run("running");
    const leaseExpiresAt = new Date(Date.now() + 4 * 60_000);
    await system.run.update({
      where: { id: working.id },
      data: { leaseOwner: "worker-1", leaseExpiresAt },
    });

    const pause = await admin("space", "pause", ids.spaceId);
    expect(pause.json).toMatchObject({
      activeRuns: 0,
      workersStopBy: leaseExpiresAt.toISOString(),
    });
    expect((await admin("space", "status", ids.spaceId)).text).toContain(
      `Stopped runs may still write until ${leaseExpiresAt.toISOString()}.`,
    );
  });

  it("refuses an unknown Space", async () => {
    await expect(admin("space", "pause", randomUUID())).rejects.toThrow("No Space has that id");
  });
});
