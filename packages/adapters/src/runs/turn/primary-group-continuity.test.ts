import { expect, it, vi } from "vitest";
import { primaryGroupHistory } from "./primary-group-continuity.js";

const scope = {
  botId: "recipient",
  spaceId: "space",
  threadId: "group-thread",
  userId: "owner",
  primaryRuntime: "fixture-runtime",
  modelProvider: "fixture-provider",
  modelId: "fixture-model",
  modelCredentialId: "recipient-connection",
  beforeSeq: 20,
  redactions: ["test-confidential-value"],
};

function row(id: string, seq: number, text: string) {
  return { id, seq, blocks: [{ kind: "text", text }] };
}

it("pairs only canonical earlier text from completed turns pinned to the same recipient", async () => {
  const recent = row("prompt-new", 12, "Second prompt");
  const earlier = row("prompt-old", 5, "First prompt: test-confidential-value");
  const prisma = {
    run: {
      findMany: vi.fn().mockResolvedValue([
        { id: "new", sourceMessage: recent },
        { id: "old", sourceMessage: earlier },
      ]),
    },
    message: {
      findFirst: vi
        .fn()
        .mockResolvedValueOnce(row("reply-new", 14, "Second reply"))
        .mockResolvedValueOnce(row("reply-old", 7, "First reply")),
    },
  };
  const history = await primaryGroupHistory(prisma as never, scope);
  expect(history.map(({ id, role }) => [id, role])).toEqual([
    ["prompt-old", "user"],
    ["reply-old", "assistant"],
    ["prompt-new", "user"],
    ["reply-new", "assistant"],
  ]);
  expect(history[0]?.content).not.toContain("test-confidential-value");
  expect(prisma.run.findMany).toHaveBeenCalledExactlyOnceWith({
    where: {
      botId: "recipient",
      spaceId: "space",
      threadId: "group-thread",
      userId: "owner",
      primaryRuntime: "fixture-runtime",
      modelProvider: "fixture-provider",
      modelId: "fixture-model",
      modelCredentialId: "recipient-connection",
      modelPinned: true,
      status: "completed",
      trigger: "user",
      routineId: null,
      sourceMessage: {
        threadId: "group-thread",
        role: "user",
        authorUserId: "owner",
        seq: { lt: 20 },
      },
    },
    select: {
      id: true,
      sourceMessage: { select: { id: true, threadId: true, seq: true, blocks: true } },
    },
    orderBy: [{ sourceMessage: { seq: "desc" } }, { id: "desc" }],
    take: 12,
  });
  expect(prisma.message.findFirst).toHaveBeenCalledTimes(2);
  for (const [call, runId, seq] of [
    [1, "new", 12],
    [2, "old", 5],
  ] as const) {
    expect(prisma.message.findFirst).toHaveBeenNthCalledWith(call, {
      where: {
        threadId: "group-thread",
        botId: "recipient",
        role: "bot",
        clientNonce: null,
        runId,
        seq: { gt: seq, lt: 20 },
      },
      select: { id: true, threadId: true, seq: true, blocks: true },
      orderBy: { seq: "desc" },
    });
  }
});

it("drops pairs containing an invalid reply without replaying the earlier question alone", async () => {
  const prisma = {
    run: {
      findMany: vi.fn().mockResolvedValue([{ id: "run", sourceMessage: row("q", 5, "Ask") }]),
    },
    message: {
      findFirst: vi
        .fn()
        .mockResolvedValue({ id: "a", seq: 6, blocks: [{ kind: "image", artifactId: "fixture" }] }),
    },
  };
  await expect(primaryGroupHistory(prisma as never, scope)).resolves.toEqual([]);
});

it("looks past unusable recent turns and repeated replies to return three distinct earlier exchanges", async () => {
  const candidates = [
    { id: "missing", sourceMessage: row("q18", 18, "No reply") },
    { id: "bad", sourceMessage: row("q14", 14, "Invalid final") },
    { id: "retry", sourceMessage: row("q10", 10, "Third question") },
    { id: "original", sourceMessage: row("q10", 10, "Third question") },
    { id: "second", sourceMessage: row("q6", 6, "Second question") },
    { id: "first", sourceMessage: row("q2", 2, "First question") },
    { id: "extra", sourceMessage: row("q0", 0, "Too old") },
  ];
  const replies = [
    { ...row("future", 20, "Not prior"), runId: "retry" },
    {
      ...row("bad-media", 17, ""),
      runId: "bad",
      blocks: [{ kind: "image", artifactId: "fixture" }],
    },
    { ...row("bad-old", 16, "Superseded reply"), runId: "bad" },
    { ...row("third-new", 13, "Third answer"), runId: "retry" },
    { ...row("third-old", 12, "Superseded reply"), runId: "retry" },
    { ...row("original", 11, "Duplicate exchange"), runId: "original" },
    { ...row("second", 8, "Second answer"), runId: "second" },
    { ...row("first", 4, "First answer"), runId: "first" },
    { ...row("extra", 1, "Too old"), runId: "extra" },
  ];
  type ReplyFilter = { where: { runId: string; seq: { lt: number; gt?: number } } };
  const matching = ({ where }: ReplyFilter) =>
    replies.filter(
      (reply) =>
        reply.runId === where.runId && reply.seq < where.seq.lt && reply.seq > (where.seq.gt ?? -1),
    );
  const prisma = {
    run: { findMany: vi.fn(async ({ take }: { take: number }) => candidates.slice(0, take)) },
    message: {
      findFirst: vi.fn(async (query: ReplyFilter) => matching(query)[0] ?? null),
    },
  };
  const history = await primaryGroupHistory(prisma as never, scope);
  expect(history.map(({ id }) => id)).toEqual(["q2", "first", "q6", "second", "q10", "third-new"]);
  expect(prisma.message.findFirst.mock.calls.map(([query]) => query.where.runId)).toEqual([
    "missing",
    "bad",
    "retry",
    "second",
    "first",
  ]);
});

it("caps work when none of the recent candidates has a final reply", async () => {
  const candidates = Array.from({ length: 14 }, (_, index) => ({
    id: `run-${index}`,
    sourceMessage: row(`prompt-${index}`, 19 - index, "Unanswered question"),
  }));
  const prisma = {
    run: { findMany: vi.fn(async ({ take }: { take: number }) => candidates.slice(0, take)) },
    message: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  await expect(primaryGroupHistory(prisma as never, scope)).resolves.toEqual([]);
  expect(prisma.message.findFirst).toHaveBeenCalledTimes(12);
});
