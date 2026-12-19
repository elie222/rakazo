import { describe, expect, it } from "vitest";
import { readThreadHistory } from "./run-assembly-history.js";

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

it("places the original conversation through the anchor before side replies", async () => {
  const main = [reply(8, "Before"), reply(9, "Anchor"), reply(10, "Later")];
  const prisma = {
    message: {
      findUniqueOrThrow: async () => ({ threadId: "main", seq: 9 }),
      findMany: async ({ where }: { where: { threadId: string; seq: { lte: number } } }) =>
        where.threadId === "main" ? main.filter((m) => m.seq <= where.seq.lte).reverse() : [],
    },
  };
  const { compactedHistory } = await readThreadHistory(
    {
      deps: { prisma },
      run: { trigger: "user", botId: "bot", threadId: "side" },
    } as unknown as ReadHistoryInput[0],
    {
      records: {
        bot: { id: "bot" },
        historyReach: "all",
        messages: [reply(0, "Side reply")],
        thread: { id: "side", sideChatOfMessageId: "message-9" },
      } as unknown as ReadHistoryInput[1]["records"],
    },
  );
  expect(compactedHistory.history.map((m) => m.content)).toEqual([
    "Before",
    "Anchor",
    "Side reply",
  ]);
});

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
