import type { AgentRuntime, JobPublisher } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { MemoryEntryStore, revertMemoryDreamRun } from "@rakazo/memory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMemoryDreaming } from "./index.js";

const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl
    ? describe
    : describe.skip;

describePostgres("MemoryDreamService (PostgreSQL + RLS + withLease + Bot->Shared)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `dream-svc-org-${suffix}`;
  const spaceId = `dream-svc-space-${suffix}`;
  const userId = `dream-svc-user-${suffix}`;
  const memberId = `dream-svc-member-${suffix}`;
  const spaceMemberId = `dream-svc-sm-${suffix}`;
  const botId = `dream-svc-bot-${suffix}`;
  const threadId = `dream-svc-thread-${suffix}`;
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    const o = asSystem(owner.prisma, "seed memory dream service postgres test");
    await o.organization.create({
      data: {
        id: organizationId,
        name: "Dream Svc Org",
        slug: organizationId,
        createdAt: new Date(),
      },
    });
    await o.user.create({
      data: {
        id: userId,
        name: "Dream User",
        email: `${userId}@rakazo.test`,
        emailVerified: true,
        timezone: "UTC",
      },
    });
    await o.member.create({
      data: {
        id: memberId,
        organizationId,
        userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await o.space.create({
      data: {
        id: spaceId,
        organizationId,
        name: "Dream Svc Space",
        createdByUserId: userId,
      },
    });
    await o.spaceMember.create({
      data: {
        id: spaceMemberId,
        spaceId,
        organizationId,
        userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await o.bot.create({
      data: {
        id: botId,
        spaceId,
        userId,
        name: "Dream Bot",
        color: "#000000",
        memoryReview: true,
      },
    });
    await o.thread.create({
      data: { id: threadId, spaceId, userId, botId, nextMessageSeq: 2 },
    });
    await o.message.createMany({
      data: [
        {
          threadId,
          seq: 0,
          role: "user",
          blocks: [{ kind: "text", text: "We finished the office move today." }],
          createdAt: new Date("2026-12-04T10:00:00Z"),
        },
        {
          threadId,
          seq: 1,
          role: "bot",
          botId,
          blocks: [{ kind: "text", text: "Got it, noted the office move is complete." }],
          createdAt: new Date("2026-12-04T10:01:00Z"),
        },
      ],
    });
  });

  afterAll(async () => {
    try {
      await runAsSystem("cleanup memory dream service postgres test", async () => {
        await owner.prisma.organization.deleteMany({ where: { id: organizationId } });
        await owner.prisma.user.deleteMany({ where: { id: userId } });
      });
    } finally {
      await app?.pool.end();
      await owner?.pool.end();
    }
  });

  it("runs Bot Pass -> chains Shared Pass -> persists encrypted snapshots -> supports revert", async () => {
    const entryStore = new MemoryEntryStore(app.prisma as unknown as PrismaClient);
    await runAsTenant({ spaceId, userId }, async () => {
      await entryStore.applyOperations({
        spaceId,
        userId,
        botId,
        scope: "bot",
        operations: [
          { action: "add", topic: "Workspace", content: "Desk is near the south window." },
        ],
        today: "2026-12-04",
        now: new Date("2026-12-04T09:00:00Z"),
      });
      await entryStore.applyOperations({
        spaceId,
        userId,
        botId,
        scope: "user",
        operations: [
          {
            action: "add",
            topic: "Logistics",
            content: "Office move is scheduled for this week.",
            until: "when office move completes",
          },
        ],
        today: "2026-12-04",
        now: new Date("2026-12-04T09:00:00Z"),
      });
    });

    const enqueued: Array<{ name: string; payload: unknown }> = [];
    const jobs = {
      enqueue: vi.fn(async (job: { name: string; payload: unknown }) => {
        enqueued.push(job);
      }),
    } as unknown as JobPublisher;

    const runtime: AgentRuntime = {
      describe: () => ({
        id: "test-pi",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { streaming: true, compaction: true, tools: false, scripted: false },
      }),
      abort: vi.fn(async () => undefined),
      run: vi.fn<AgentRuntime["run"]>(async function* (request) {
        const isBotPass = request.prompt.includes("<readonly_shared_memories>");
        const text = isBotPass
          ? JSON.stringify({
              operations: [
                {
                  op: "add",
                  kind: "profile",
                  topic: "Logistics",
                  content: "Office move completed on 2026-12-04.",
                },
              ],
              sharedSignals: [
                {
                  targetShortId: "s1",
                  kind: "resolved",
                  evidence: "User confirmed the office move finished today.",
                  observedDate: "2026-12-04",
                },
              ],
            })
          : JSON.stringify({
              operations: [
                {
                  op: "archive",
                  shortId: "s1",
                  reason: "Office move completed per bot signal.",
                },
              ],
            });
        yield { type: "done", text };
      }),
    };

    const deps = {
      prisma: app.prisma,
      runtime,
      jobs,
      events: { publishSpaceChange: vi.fn(async () => undefined) },
      resolveModel: async () => ({ provider: "openai", id: "gpt-4o-mini" }),
    };

    const botResult = await runMemoryDreaming(deps, {
      spaceId,
      scope: "bot",
      botId,
      triggerReason: "eval",
      force: true,
      skipBilling: true,
      now: new Date("2026-12-05T03:00:00Z"),
    });
    expect(botResult).toMatchObject({
      outcome: "applied",
      cursorFromSeq: -1,
      cursorToSeq: 1,
    });
    expect(enqueued).toContainEqual(
      expect.objectContaining({
        name: "memory.dream",
        payload: { spaceId, scope: "user", triggerReason: "eval" },
      }),
    );

    const sharedResult = await runMemoryDreaming(deps, {
      spaceId,
      scope: "user",
      triggerReason: "eval",
      force: true,
      skipBilling: true,
      now: new Date("2026-12-05T03:05:00Z"),
    });
    expect(sharedResult).toMatchObject({
      outcome: "applied",
      stats: expect.objectContaining({ archived: 1, signalsConsumed: 1 }),
    });

    if (botResult.outcome === "applied") {
      const reverted = await runAsTenant({ spaceId, userId }, () =>
        revertMemoryDreamRun(app.prisma, {
          spaceId,
          userId,
          runId: botResult.runId,
        }),
      );
      expect(reverted).toMatchObject({ outcome: "reverted", deletedEntryIds: expect.any(Array) });
    }
  });
});
