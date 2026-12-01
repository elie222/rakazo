import { describe, expect, it, vi } from "vitest";
import type { ToolCallRecordInput } from "./tool-call-records.js";
import { createToolCallRecord, runToolCallRecords } from "./tool-call-records.js";

const record: ToolCallRecordInput = {
  spaceId: "space-1",
  threadId: "thread-1",
  botId: "bot-1",
  runId: "run-1",
  executionId: "exec-1",
  tool: "mail_execute",
  durationMs: 1200,
  outcome: "failed",
  error: "401 Unauthorized",
};

/** The run row as the write reads it, plus what is left of its conversation. */
function database(options: {
  run: { status: string; sourceMessageId: string | null } | undefined;
  reply?: boolean;
}) {
  const create = vi.fn(async () => ({}));
  const findFirst = vi.fn(async () => (options.reply ? { id: "reply-1" } : null));
  const prisma = {
    $transaction: (work: (tx: unknown) => Promise<unknown>) =>
      work({
        $queryRaw: async () => (options.run ? [options.run] : []),
        message: { findFirst },
        toolCallRecord: { create },
      }),
  };
  return { prisma: prisma as never, create, findFirst };
}

describe("createToolCallRecord", () => {
  it("keeps a call of a run that is still going, before it has written any message", async () => {
    const { prisma, create } = database({ run: { status: "running", sourceMessageId: null } });
    await createToolCallRecord(prisma, record);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("keeps a late call of an ended run whose source message is still there", async () => {
    const { prisma, create, findFirst } = database({
      run: { status: "completed", sourceMessageId: "message-1" },
    });
    await createToolCallRecord(prisma, record);
    expect(create).toHaveBeenCalledTimes(1);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("keeps a late call of an ended run that has no source message but has replies", async () => {
    const { prisma, create } = database({
      run: { status: "completed", sourceMessageId: null },
      reply: true,
    });
    await createToolCallRecord(prisma, record);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("does not bring back a record of a run whose conversation was cleared", async () => {
    // A clear deletes the source message (which unlinks it from the run) and the replies.
    const { prisma, create } = database({
      run: { status: "completed", sourceMessageId: null },
      reply: false,
    });
    await createToolCallRecord(prisma, record);
    expect(create).not.toHaveBeenCalled();
  });

  it("writes nothing for a cancelled run", async () => {
    const { prisma, create } = database({
      run: { status: "cancelled", sourceMessageId: "message-1" },
      reply: true,
    });
    await createToolCallRecord(prisma, record);
    expect(create).not.toHaveBeenCalled();
  });

  it("writes nothing for a run that no longer exists", async () => {
    const { prisma, create } = database({ run: undefined });
    await createToolCallRecord(prisma, record);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("runToolCallRecords", () => {
  const row = (executionId: string, outcome: string) => ({
    executionId,
    tool: "mail_execute",
    durationMs: 10,
    outcome,
    arguments: null,
    error: null,
    resultBytes: null,
    resultShortened: false,
    resultHead: null,
  });

  it("picks the calls to explain before it limits them, so later successes cannot push a failure out", async () => {
    const findMany = vi.fn(async () => [
      row("late-failure", "failed"),
      row("early-failure", "failed"),
    ]);
    const calls = await runToolCallRecords({ toolCallRecord: { findMany } } as never, {
      spaceId: "space-1",
      runId: "run-1",
      explainedOnly: true,
    });
    const query = (findMany.mock.calls[0] as unknown as [{ where: unknown; take: number }])[0];
    // The filter is part of the same query that takes the newest rows, not applied afterwards.
    expect(query.where).toEqual({
      spaceId: "space-1",
      runId: "run-1",
      OR: [{ outcome: "failed" }, { resultShortened: true }],
    });
    expect(query.take).toBeGreaterThan(0);
    expect(calls.map((call) => call.executionId)).toEqual(["early-failure", "late-failure"]);
  });

  it("reads every kind of call when nothing asks for the explained ones only", async () => {
    const findMany = vi.fn(async () => []);
    await runToolCallRecords({ toolCallRecord: { findMany } } as never, {
      spaceId: "space-1",
      runId: "run-1",
    });
    const query = (findMany.mock.calls[0] as unknown as [{ where: unknown; take: number }])[0];
    expect(query.where).toEqual({ spaceId: "space-1", runId: "run-1" });
  });
});
