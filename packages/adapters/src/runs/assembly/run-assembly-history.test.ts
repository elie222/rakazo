import type { PrismaClient } from "@rakazo/db";
import { inboundHistorySources, loadRunHistory } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { loadTurnContext, readThreadHistory } from "./run-assembly-history.js";

type ReadHistoryInput = Parameters<typeof readThreadHistory>;

function reply(seq: number, text: string, earlierRoutineResult = false, role = "bot") {
  return {
    id: `message-${seq}`,
    seq,
    role,
    blocks: [{ kind: "text", text }],
    steeringMessages: [],
    earlierRoutineResult,
  };
}

async function routineHistory(messages: ReturnType<typeof reply>[], cursor: number | null = null) {
  const { compactedHistory, threadContext } = await readThreadHistory(
    {
      deps: {
        prisma: {
          thread: { findUniqueOrThrow: async () => ({ historyCompactedUpToSeq: cursor }) },
        },
      },
      run: { trigger: "routine" },
    } as unknown as ReadHistoryInput[0],
    {
      records: {
        bot: { id: "bot" },
        historyReach: "recent",
        messages: [...messages].reverse(),
        thread: {
          id: "thread",
          historyCompactionSummary: "Private summary",
          historyCompactedUpToSeq: null,
        },
      } as unknown as ReadHistoryInput[1]["records"],
    },
  );
  return { ...compactedHistory, includeSemanticRecall: threadContext.includeSemanticRecall };
}

it.each([
  ...["cloud_agent", "purchase", "phone_call"].map((trigger) => ({
    trigger,
    cursor: 2,
    outsideWindow: false,
    usable: false,
  })),
  { trigger: "media", cursor: 1, outsideWindow: false, usable: true },
  { trigger: "webhook", cursor: 2, outsideWindow: false, usable: false },
  { trigger: "media", cursor: 2, outsideWindow: true, usable: false },
  { trigger: "media", cursor: 3, outsideWindow: false, usable: false },
])(
  "isolates $trigger delivery prompts at summary cursor $cursor (outside window: $outsideWindow)",
  async ({ trigger, cursor, outsideWindow, usable }) => {
    const rows = [
      { ...reply(3, "own", false, "user"), clientNonce: "delivery-group:message-2:0" },
      { ...reply(2, "sibling", false, "user"), clientNonce: "webhook:event" },
      reply(1, "covered"),
    ];
    const launch = {
      id: "turn",
      spaceId: "space",
      delegatedFromRunId: null,
      trigger: "webhook",
      threadId: "thread",
      botId: "bot",
      userId: "owner",
      sourceMessageId: "message-3",
    };
    const run =
      trigger !== "webhook"
        ? {
            ...launch,
            id: "wake",
            spaceId: "space",
            trigger,
            delegatedFromRunId: launch.id,
            sourceMessageId: null,
          }
        : launch;
    const prisma = {
      $queryRaw: vi.fn().mockResolvedValueOnce([launch]).mockResolvedValue([]),
      message: {
        findMany: async () => (outsideWindow ? rows.slice(0, 1) : rows),
        findFirst: async ({ where }: { where: { id: string } }) =>
          rows.find((row) => row.id === where.id) ?? null,
      },
      steeringMessage: { findMany: async () => [] },
    } as unknown as PrismaClient;
    const { messages, firstSiblingSeq } = await loadRunHistory(
      prisma,
      run,
      10,
      undefined,
      undefined,
      {
        includeToolHistory: false,
        inboundSources: await inboundHistorySources(prisma, run),
      },
    );
    expect(firstSiblingSeq).toBe(2);
    const { compactedHistory, threadContext } = await readThreadHistory(
      { deps: { prisma }, run } as unknown as ReadHistoryInput[0],
      {
        records: {
          bot: { id: run.botId },
          messages,
          firstSiblingSeq,
          historyReach: "all",
          thread: {
            id: run.threadId,
            historyCompactionSummary: "Earlier context",
            historyCompactedUpToSeq: cursor,
          },
        } as unknown as ReadHistoryInput[1]["records"],
      },
    );
    expect(compactedHistory.summary).toBe(usable ? "Earlier context" : null);
    expect(threadContext.includeSemanticRecall).toBe(usable);
    const ids = compactedHistory.history.map(({ id }) => id);
    expect(ids).toContain(launch.sourceMessageId);
    expect(ids).not.toContain("message-2");
  },
);

describe("routine history alongside chat", () => {
  it("clips oversized chat replies and earlier results", async () => {
    const text = "A".repeat(30_000);
    const { history } = await routineHistory([reply(1, text, true), reply(2, text)]);
    expect(history.map((message) => message.content)).toEqual(
      Array(2).fill(`${"A".repeat(1_990)}\n[clipped]`),
    );
  });

  it("drops the oldest recent replies when the replay budget is full", async () => {
    const text = "A".repeat(2_000);
    const recent = Array.from({ length: 10 }, (_, index) => reply(index + 3, text));
    const { history } = await routineHistory([
      reply(1, text, true),
      reply(2, text, true),
      ...recent,
    ]);
    expect(history.map((message) => message.seq)).toEqual([1, 2, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("keeps an owner decision ahead of newer reports that fill the budget", async () => {
    const reports = Array.from({ length: 10 }, (_, index) => reply(index + 2, "A".repeat(30_000)));
    const { history } = await routineHistory([
      reply(1, "Skip tomorrow's report", false, "user"),
      ...reports,
    ]);
    expect(history.map((message) => message.seq)).toEqual([1, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("uses a cursor advanced after record loading without using summary or recall", async () => {
    const { history, summary, includeSemanticRecall } = await routineHistory(
      [reply(1, "Earlier result", true), reply(2, "At the cursor"), reply(3, "After the cursor")],
      2,
    );
    expect(history.map((message) => message.seq)).toEqual([3]);
    expect(summary).toBeNull();
    expect(includeSemanticRecall).toBe(false);
  });
});

it.each([undefined, 2])(
  "isolates stored memory, scratchpad notes and ticket comments at sibling sequence %s",
  async (firstSiblingSeq) => {
    const note = {
      id: "item",
      title: "open task",
      notes: "group-marker",
      status: "open",
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const prisma = {
      steeringMessage: { findMany: async () => [] },
      board: { findUnique: async () => ({ id: "board", ticketPrefix: "RAK" }) },
      ticket: {
        findMany: async () => [{ id: "ticket", number: 1, title: "Test", status: "open" }],
      },
      ticketComment: { findMany: async () => [{ ticketId: "ticket", body: "sibling comment" }] },
      scratchpadItem: { findMany: async () => [note], count: async () => 0 },
    };
    const { scratchpadContext, memoryDocuments, ticketContext } = await loadTurnContext(
      {
        run: { trigger: "webhook", botId: "bot", spaceId: "space" },
        runId: "run",
        deps: {
          prisma,
          memory: {
            read: async () => ({ documents: [{ path: "memory.md", content: note.notes }] }),
          },
        },
      } as unknown as Parameters<typeof loadTurnContext>[0],
      {
        records: {
          firstSiblingSeq,
          ticketBoardEnabled: true,
          task: { prompt: "Review RAK-1" },
          bot: { id: "bot" },
          messages: [],
          thread: { id: "chat" },
          conversationThread: {},
        },
        connected: {},
        thread: { compactedHistory: { history: [] }, threadContext: {} },
      } as unknown as Parameters<typeof loadTurnContext>[1],
    );
    if (firstSiblingSeq == null) expect(ticketContext).toContain("sibling comment");
    else expect(ticketContext).toBeUndefined();
    expect(memoryDocuments).toHaveLength(firstSiblingSeq == null ? 2 : 0);
    if (firstSiblingSeq == null) expect(scratchpadContext).toContain(note.notes);
    else expect(scratchpadContext).toBe("");
  },
);
