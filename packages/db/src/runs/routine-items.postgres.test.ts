import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createOrganizationWithDefaultSpace } from "../account/bootstrap-user.js";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsTenant } from "../database/row-security.js";
import { finalizeRun } from "../threads/events.js";
import type { RoutineItemNote, RoutineItemScope } from "./routine-items.js";
import {
  listSkippedEvents,
  pruneRoutineItems,
  readRoutineItems,
  recordSkippedEvent,
} from "./routine-items.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE === "1" && databaseUrl ? describe : describe.skip;

describePostgres("routine item decisions", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let threadId: string;
  let scope: RoutineItemScope;
  const userId = randomUUID();
  const spaceId = randomUUID();

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    system = asSystem(db.prisma);
    await system.user.create({
      data: { id: userId, name: "Routine owner", email: `${userId}@example.com` },
    });
    await createOrganizationWithDefaultSpace(system, {
      orgId: spaceId,
      userId,
      name: "Routine item tests",
      slug: spaceId,
    });
    const bot = await system.bot.create({
      data: {
        spaceId,
        userId,
        name: "Digest",
        color: "#112233",
        thread: { create: { spaceId, userId } },
      },
      include: { thread: true },
    });
    if (!bot.thread) throw new Error("Fixture thread missing");
    const botId = bot.id;
    threadId = bot.thread.id;
    const routine = await system.routine.create({
      data: {
        spaceId,
        userId,
        botId,
        name: "Digest",
        prompt: "Check the feed",
        crons: [],
        rememberItems: true,
      },
    });
    scope = { spaceId, userId, botId, routineId: routine.id };
  });

  afterAll(async () => {
    try {
      if (system) {
        await system.organization.deleteMany({ where: { id: spaceId } });
        await system.user.deleteMany({ where: { id: userId } });
      }
    } finally {
      await db?.prisma.$disconnect();
      await db?.pool.end();
    }
  });

  async function start(runThreadId = threadId) {
    const { spaceId, botId, userId, routineId } = scope;
    const threadId = runThreadId;
    const task = await system.task.create({
      data: { spaceId, botId, threadId, userId, prompt: "Check the feed", status: "running" },
    });
    const run = await system.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        userId,
        routineId,
        taskId: task.id,
        trigger: "routine",
        status: "running",
        startedAt: new Date(),
        leaseOwner: "test-worker",
        leaseFence: 1,
      },
    });
    const attempt = await system.attempt.create({
      data: { runId: run.id, fence: 1, status: "running" },
    });
    return {
      spaceId,
      botId,
      threadId,
      runId: run.id,
      taskId: task.id,
      attemptId: attempt.id,
      leaseOwner: "test-worker",
      leaseFence: 1,
    };
  }

  const skipped = (key: string): RoutineItemNote => ({ key, decision: "skipped" });
  const reported = (key: string, replyExcerpt = "The article changed."): RoutineItemNote => ({
    key,
    decision: "reported",
    replyExcerpt,
  });
  const lookup = (keys?: string[], now = new Date()) =>
    runAsTenant(scope, () => readRoutineItems(db.prisma, scope, now, keys));

  it("records a silent skip and records a report only when a final reply commits", async () => {
    const input = await start();
    await runAsTenant(scope, () =>
      finalizeRun(db.prisma, {
        ...input,
        outcome: "completed",
        blocks: [],
        routineItemNotes: [skipped("quiet-skip"), reported("quiet-report")],
      }),
    );
    expect(await lookup(["quiet-skip", "quiet-report"])).toEqual([
      expect.objectContaining(skipped("quiet-skip")),
    ]);

    const reporting = await start();
    await runAsTenant(scope, () =>
      finalizeRun(db.prisma, {
        ...reporting,
        outcome: "completed",
        blocks: [{ kind: "text", text: "The article changed." }],
        routineItemNotes: [reported("quiet-skip"), reported("omitted", "The other article.")],
      }),
    );
    expect(await lookup(["quiet-skip", "omitted"])).toEqual([
      expect.objectContaining({ key: "quiet-skip", decision: "reported" }),
    ]);
  });

  it("records a private chat routine's decisions for its next run", async () => {
    const memberThread = await system.thread.create({
      data: { spaceId, userId, memberBotId: scope.botId, memberUserId: userId },
    });
    const input = await start(memberThread.id);
    await runAsTenant(scope, () =>
      finalizeRun(db.prisma, {
        ...input,
        outcome: "completed",
        blocks: [],
        routineItemNotes: [skipped("private-skip")],
      }),
    );
    expect(await lookup(["private-skip"])).toEqual([
      expect.objectContaining(skipped("private-skip")),
    ]);
  });

  it("refuses a stale fence and keeps a successful decision's original timestamp on retry", async () => {
    const input = await start();
    const finish = (leaseFence: number) =>
      runAsTenant(scope, () =>
        finalizeRun(db.prisma, {
          ...input,
          leaseFence,
          outcome: "completed",
          blocks: [],
          routineItemNotes: [skipped("retried")],
        }),
      );

    await expect(finish(2)).resolves.toBe(false);
    expect(await lookup(["retried"])).toEqual([]);
    await finish(1);
    const decisions = await lookup(["retried"]);
    expect(decisions).toEqual([expect.objectContaining(skipped("retried"))]);
    await expect(finish(1)).resolves.toBe(false);
    const next = await start();
    await runAsTenant(scope, () =>
      finalizeRun(db.prisma, {
        ...next,
        outcome: "completed",
        blocks: [],
        routineItemNotes: [skipped("retried")],
      }),
    );
    expect(await lookup(["retried"])).toEqual(decisions);
  });

  it("finds items beyond the preview cap until their age expires", async () => {
    const input = await start();
    const notes = Array.from({ length: 11 }, (_, index) => skipped(`preview-${index}`));
    await runAsTenant(scope, () =>
      finalizeRun(db.prisma, {
        ...input,
        outcome: "completed",
        blocks: [],
        routineItemNotes: notes,
      }),
    );
    const preview = await lookup();
    expect(preview).toHaveLength(10);
    const omitted = notes.find((note) => !preview.some(({ key }) => key === note.key))!;
    const [item] = await lookup([omitted.key]);
    expect(item).toMatchObject(omitted);
    const expiry = new Date(Date.parse(item!.at) + 30 * 24 * 60 * 60 * 1000);
    expect(await lookup([omitted.key], expiry)).toEqual([]);
    await pruneRoutineItems(db.prisma, expiry);
    expect(await lookup([omitted.key])).toEqual([]);
  });

  it("saves the reply when the routine item index key cannot be loaded", async () => {
    const input = await start();
    const withoutContentEncryption = createDb(databaseUrl!, { encryptContent: false });
    vi.spyOn(withoutContentEncryption.contentKeys, "all").mockRejectedValueOnce(
      new Error("Key provider unavailable"),
    );
    try {
      await runAsTenant(scope, () =>
        finalizeRun(withoutContentEncryption.prisma, {
          ...input,
          outcome: "completed",
          blocks: [{ kind: "text", text: "The article changed." }],
          routineItemNotes: [reported("missing-index-key")],
        }),
      );
      expect(await system.message.findFirst({ where: { runId: input.runId } })).toMatchObject({
        blocks: [{ kind: "text", text: "The article changed." }],
      });
      expect(await lookup(["missing-index-key"])).toEqual([]);
    } finally {
      await withoutContentEncryption.prisma.$disconnect();
      await withoutContentEncryption.pool.end();
    }
  });

  it("rolls back the reply and decisions together if finalization does not commit", async () => {
    const input = await start();
    await expect(
      runAsTenant(scope, () =>
        finalizeRun(db.prisma, {
          ...input,
          outcome: "completed",
          blocks: [{ kind: "text", text: "New article" }],
          routineItemNotes: [{ key: null as unknown as string, decision: "skipped" }],
        }),
      ),
    ).rejects.toThrow(/must be of type string/i);
    expect(await lookup(["rollback"])).toEqual([]);
    expect(await system.message.findFirst({ where: { runId: input.runId } })).toBeNull();
    expect(await system.run.findUnique({ where: { id: input.runId } })).toMatchObject({
      status: "running",
    });
  });

  it("keeps exact item lookups stable after rotating the Space encryption key", async () => {
    const note = skipped("rotation-example");
    const finish = async () => {
      const input = await start();
      await runAsTenant(scope, () =>
        finalizeRun(db.prisma, {
          ...input,
          outcome: "completed",
          blocks: [],
          routineItemNotes: [note],
        }),
      );
    };
    await finish();
    const before = await lookup([note.key]);
    expect(before).toEqual([expect.objectContaining(note)]);
    await db.contentKeys.rotate(scope.spaceId);
    await finish();
    expect(await lookup([note.key])).toEqual(before);
  });

  it("prunes more than one batch of expired decisions and preserves live ones", async () => {
    const { routineId, userId, spaceId } = scope;
    const now = new Date();
    const expired = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000);
    const decisions = Array.from({ length: 501 }, (_, index) => ({
      id: `${routineId}-prune-${index}`,
      routineId,
      spaceId,
      userId,
      itemKey: `old-${index}`,
      decision: "skipped" as const,
      decidedAt: expired,
    }));
    const liveId = `${routineId}-prune-live`;
    await system.routineItem.createMany({
      data: [...decisions, { ...decisions[0]!, id: liveId, itemKey: "live", decidedAt: now }],
    });

    await pruneRoutineItems(db.prisma, now);

    expect(await system.routineItem.count({ where: { routineId, decidedAt: expired } })).toBe(0);
    expect(await system.routineItem.findUnique({ where: { id: liveId } })).toBeTruthy();
  });

  it("lists every skipped event a page at a time, apart from the items a run remembers", async () => {
    const now = new Date();
    const envelope = `id: ${"x".repeat(1_000)}`;
    // Pairs share a time, so a page can end between two of them.
    for (let at = 0; at < 45; at++) {
      const decidedAt = new Date(now.getTime() - Math.floor(at / 2) * 1_000);
      const event = { key: `skipped-${at}`, text: `${envelope}\nsubject: Refund ${at}` };
      await recordSkippedEvent(system, scope, event, decidedAt);
    }
    const first = await listSkippedEvents(system, scope, now);
    const second = await listSkippedEvents(system, scope, now, first.nextCursor!);
    const third = await listSkippedEvents(system, scope, now, second.nextCursor!);
    expect(third.nextCursor).toBeNull();
    const events = [first, second, third].flatMap((page) => page.events);
    expect(events).toHaveLength(45);
    expect(new Set(events.map(({ text }) => text.split("subject: ")[1])).size).toBe(45);
    expect(JSON.stringify(await readRoutineItems(system, scope, now))).not.toContain("Refund");
  });

  it("forgets decisions when a routine changes owners", async () => {
    const input = await start();
    await runAsTenant(scope, () =>
      finalizeRun(db.prisma, {
        ...input,
        outcome: "completed",
        blocks: [],
        routineItemNotes: [skipped("before-transfer")],
      }),
    );
    const { routineId } = scope;
    await system.routine.update({ where: { id: routineId }, data: { userId: "new-owner" } });
    expect(await system.routineItem.count({ where: { routineId } })).toBe(0);
    expect(await system.routine.findUnique({ where: { id: routineId } })).toMatchObject({
      rememberItems: false,
    });
  });
});
