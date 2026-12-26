import { describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { listUsageRecords, recordUsage } from "./usage.js";

function client(createMany: ReturnType<typeof vi.fn>) {
  const tx = { usageRecord: { createMany }, modelCreditEntry: { findUnique: async () => null } };
  return {
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(tx),
  } as unknown as Pick<PrismaClient, "$transaction">;
}

describe("usage ledger", () => {
  it("retains charged usage arriving after its run was deleted", async () => {
    const createMany = vi.fn(async (_args: { data: Prisma.UsageRecordCreateManyInput[] }) => ({
      count: 1,
    }));
    const prisma = client(createMany);
    await recordUsage(
      prisma,
      {
        type: "usage",
        provider: "fixture",
        model: "test",
        callId: "late-call",
        inputTokens: 10,
        outputTokens: 2,
      },
      { spaceId: "space-fixture", userId: "user-fixture", runId: "deleted-run" },
    );
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0]?.[0]).toMatchObject({
      data: [
        expect.objectContaining({
          runId: "deleted-run",
          parentRunId: "deleted-run",
          inputTokens: 10,
        }),
      ],
    });
  });
  it("persists every reported bucket and durable operation attribution idempotently", async () => {
    const createMany = vi.fn(async (_args: { data: Prisma.UsageRecordCreateManyInput[] }) => ({
      count: 1,
    }));
    const prisma = client(createMany);
    const event = {
      type: "usage" as const,
      provider: "fixture",
      model: "test",
      callId: "call-fixture",
      inputTokens: 60,
      outputTokens: 30,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
      reasoningTokens: 10,
      totalTokens: 130,
      costUsd: 0.001,
      costSource: "fixture",
      pricingVersion: "v1",
      operationKind: "subagent" as const,
      agentId: "agent-fixture",
      billing: "subscription" as const,
    };
    await recordUsage(prisma, event, {
      spaceId: "space-fixture",
      userId: "user-fixture",
      botId: "bot-fixture",
      parentRunId: "run-fixture",
      operationId: "operation-fixture",
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          callId: event.callId,
          inputTokens: 60,
          outputTokens: 30,
          cacheReadTokens: 40,
          reasoningTokens: 10,
          operationKind: "subagent",
          agentId: "agent-fixture",
          parentRunId: "run-fixture",
          cacheWriteTokens: 0,
          billing: "subscription",
        }),
      ],
      skipDuplicates: true,
    });
  });
  it("keeps unknown usage null and never invents a foreground run for background work", async () => {
    const createMany = vi.fn(async (_args: { data: Prisma.UsageRecordCreateManyInput[] }) => ({
      count: 1,
    }));
    const prisma = client(createMany);
    await recordUsage(
      prisma,
      { type: "usage", provider: "fixture", model: "test", inputTokens: null, outputTokens: null },
      {
        spaceId: "space-fixture",
        userId: "user-fixture",
        operationKind: "compaction",
        operationId: "job-fixture",
      },
    );
    const data = createMany.mock.calls[0]?.[0].data[0];
    expect(data).toMatchObject({
      operationKind: "compaction",
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      costUsd: null,
    });
    expect(data?.runId).toBeUndefined();
  });
  it("fills in who paid when a later report reconciles a recorded call", async () => {
    const updateMany = vi.fn(async (_args: { data: { billing?: string } }) => ({ count: 1 }));
    const tx = { usageRecord: { createMany: vi.fn(async () => ({ count: 0 })), updateMany } };
    const prisma = {
      $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(tx),
    } as unknown as Pick<PrismaClient, "$transaction">;
    const event = {
      type: "usage" as const,
      provider: "fixture",
      model: "test",
      callId: "call-fixture",
      inputTokens: 10,
      outputTokens: 2,
    };
    const attribution = {
      fundingSource: "operator" as const,
      spaceId: "space-fixture",
      userId: "user-fixture",
    };
    await recordUsage(prisma, event, attribution, true);
    await recordUsage(prisma, { ...event, billing: "deployment" }, attribution, true);
    expect(updateMany.mock.calls.map(([args]) => args.data.billing)).toEqual([
      undefined,
      "deployment",
    ]);
  });
  it("records usage whose first transaction lost a deadlock", async () => {
    const createMany = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("deadlock"), { code: "P2034" }))
      .mockResolvedValueOnce({ count: 1 });
    await recordUsage(
      client(createMany),
      { type: "usage", provider: "fixture", model: "test", inputTokens: 1, outputTokens: 1 },
      { spaceId: "space-fixture", userId: "user-fixture", runId: "run-fixture" },
    );
    expect(createMany).toHaveBeenCalledTimes(2);
  });
});

describe("usage list", () => {
  const record = (id: string, createdAt: string) => ({
    id,
    botId: null,
    runId: "run-fixture",
    provider: "p",
    model: "m",
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cacheWrite1hTokens: null,
    reasoningTokens: null,
    totalTokens: 2,
    costUsd: 0.01,
    costSource: null,
    pricingVersion: null,
    usageSource: null,
    callId: null,
    operationId: null,
    operationKind: "answer",
    parentRunId: "run-fixture",
    agentId: null,
    createdAt: new Date(createdAt),
  });
  const prismaFor = (rows: ReturnType<typeof record>[], runs: { id: string }[] = []) => {
    const findMany = vi.fn(async (_args: unknown) => rows);
    const runFindMany = vi.fn(async (_args: unknown) => runs);
    return {
      prisma: {
        usageRecord: { findMany },
        run: { findMany: runFindMany },
      } as unknown as Pick<PrismaClient, "usageRecord" | "run">,
      findMany,
      runFindMany,
    };
  };

  it("returns a page and a cursor only while more rows remain", async () => {
    const { prisma, findMany } = prismaFor([
      record("a", "2026-12-20T10:00:00.000Z"),
      record("b", "2026-12-20T10:00:00.000Z"),
      record("c", "2026-12-20T09:00:00.000Z"),
    ]);
    const page = await listUsageRecords(
      prisma,
      { spaceId: "space-fixture", userId: "user-fixture" },
      { limit: 2 },
    );
    expect(page.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(page.nextCursor).toEqual({ createdAt: "2026-12-20T10:00:00.000Z", id: "b" });
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({
      where: { spaceId: "space-fixture", userId: "user-fixture", fundingSource: "customer" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 3,
    });
  });

  it("pages past a cursor at the same millisecond without repeating its row", async () => {
    const { prisma, findMany } = prismaFor([]);
    await listUsageRecords(
      prisma,
      { spaceId: "space-fixture", userId: "user-fixture" },
      {
        limit: 1,
        cursor: { createdAt: "2026-12-20T10:00:00.000Z", id: "b" },
      },
    );
    const args = findMany.mock.calls[0]?.[0] as { where: { AND?: unknown } } | undefined;
    expect(args?.where.AND).toEqual([
      {
        OR: [
          { createdAt: { lt: new Date("2026-12-20T10:00:00.000Z") } },
          { createdAt: new Date("2026-12-20T10:00:00.000Z"), id: { lt: "b" } },
        ],
      },
    ]);
    const paged = findMany.mock.calls[0]?.[0] as { take?: number } | undefined;
    expect(paged?.take).toBe(2);
  });

  it("limits a thread to its runs and their subagent calls, scoped to the member's Space", async () => {
    const { prisma, findMany, runFindMany } = prismaFor([], [{ id: "run-a" }]);
    const page = await listUsageRecords(
      prisma,
      { spaceId: "space-fixture", userId: "user-fixture" },
      { threadId: "thread-fixture" },
    );
    expect(page.nextCursor).toBeNull();
    expect(runFindMany).toHaveBeenCalledWith({
      where: { threadId: "thread-fixture", spaceId: "space-fixture", userId: "user-fixture" },
      select: { id: true },
    });
    const args = findMany.mock.calls[0]?.[0] as { where: { AND?: unknown } } | undefined;
    expect(args?.where.AND).toEqual([
      { OR: [{ runId: { in: ["run-a"] } }, { parentRunId: { in: ["run-a"] } }] },
    ]);
  });
});
