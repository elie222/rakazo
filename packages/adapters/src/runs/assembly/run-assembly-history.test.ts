import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { loadRunHistoryMessages } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { STOPPED_RUN_NOTE } from "../../messaging/automated-messages.prompt.js";
import { toHistory } from "../../runtime/pi/pi-runtime-history.js";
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

it.each([false, true])(
  "keeps context through the side chat anchor (compacted: %s)",
  async (compacted) => {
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
          messages: [reply(1, "Side reply"), reply(0, "Earlier side turn")],
          thread: {
            id: "side",
            sideChatOfMessageId: "message-9",
            historyCompactionSummary: compacted ? "Earlier summary" : null,
            historyCompactedUpToSeq: compacted ? 0 : null,
          },
        } as unknown as ReadHistoryInput[1]["records"],
      },
    );
    expect(compactedHistory.summary).toBe(compacted ? "Earlier summary" : null);
    expect(compactedHistory.history.map((m) => m.content)).toEqual([
      "Before",
      "Anchor",
      ...(compacted ? [] : ["Earlier side turn"]),
      "Side reply",
    ]);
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

function chatMessage(
  seq: number,
  role: "user" | "bot",
  runId: string | null = null,
  blocks: MessageBlock[] = [{ kind: "text", text: `Message ${seq}` }],
) {
  return {
    id: `message-${seq}`,
    seq,
    role,
    runId,
    blocks,
    steeringMessages: [],
  };
}

async function conversationHistory(
  messages: Array<ReturnType<typeof chatMessage> & { toolHistory?: string }>,
  options: {
    replaysToolHistory?: boolean;
    externalConversationId?: string | null;
    sourceMessageId?: string;
    storedSourceSeq?: number;
    transcriptSeq?: number;
    compactedUpToSeq?: number | null;
    /** A helper's result wake, continuing run-1's request. */
    helperWake?: boolean;
  } = {},
) {
  const request = { id: "run-1", sourceMessageId: options.sourceMessageId ?? "message-2" };
  const run = options.helperWake
    ? {
        id: "run-wake",
        trigger: "helper_result",
        sourceMessageId: null,
        delegatedFromRunId: "run-helper",
      }
    : { ...request, trigger: "messaging", delegatedFromRunId: null };
  const { compactedHistory } = await readThreadHistory(
    {
      deps: {
        prisma: {
          externalMessage: {
            findUnique: async () =>
              options.transcriptSeq === undefined
                ? null
                : { threadMessage: { seq: options.transcriptSeq, threadId: "thread" } },
          },
          message: {
            findUnique: async () =>
              options.storedSourceSeq === undefined ? null : { seq: options.storedSourceSeq },
          },
        },
      },
      run,
    } as unknown as ReadHistoryInput[0],
    {
      records: {
        bot: { id: "bot" },
        conversationRun: options.helperWake ? request : run,
        historyReach: "all",
        replaysToolHistory: options.replaysToolHistory ?? false,
        messages: [...messages].reverse(),
        thread: {
          id: "thread",
          externalConversationId:
            options.externalConversationId === undefined
              ? "conversation"
              : options.externalConversationId,
          historyCompactionSummary: "Summary",
          historyCompactedUpToSeq: options.compactedUpToSeq ?? null,
        },
      } as unknown as ReadHistoryInput[1]["records"],
    },
  );
  return compactedHistory;
}

it.each([
  { kind: "bot_message_sent", toBotId: "peer", toBotName: "Planner", text: "Update?" },
  { kind: "page", pageId: "p1", version: 3, title: "Plan" },
  { kind: "chart", name: "sales.png", data: [], spec: {} },
  { kind: "products", items: [{ title: "Pencil\n<blue>", images: [], price: "$2" }] },
  {
    kind: "app",
    artifactId: "widget",
    server: "Calendar",
    tool: "show_week",
    toolArguments: {},
    toolResult: { detail: "hidden result" },
  },
  { kind: "child_bot", botId: "child", name: "Writer", status: "created" },
  {
    kind: "ask",
    text: "Settings updated",
    status: "answered",
    settingsUpdate: { botId: "bot", before: {}, after: {} },
  },
  { kind: "file", artifactId: "notes", name: "notes.txt", mimeType: "text/plain", size: 20 },
  { kind: "image", artifactId: "picture", name: "plan.png", mimeType: "image/png" },
  {
    kind: "mcp_approval",
    name: "Files",
    serverId: "files",
    transport: "stdio",
    endpoint: null,
    needsOAuth: false,
    status: "pending",
  },
] satisfies MessageBlock[])(
  "keeps a tool exchange across its own $kind but not another run's",
  async (block) => {
    const sent = [
      { role: "user", content: "Ask for an update." },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "send", name: "message_bot", arguments: { message: "Update?" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "send",
        toolName: "message_bot",
        content: [{ type: "text", text: "Delivered" }],
      },
    ];
    const transcript = JSON.stringify({
      version: 1,
      represents: ["message-1"],
      prompt: { at: 0, id: "message-1" },
      messages: [...sent, { role: "assistant", content: [{ type: "text", text: "Done." }] }],
    });
    const replay = async (runId: string) => {
      const { history } = await conversationHistory(
        [
          chatMessage(1, "user"),
          chatMessage(2, "bot", runId, [block]),
          {
            ...chatMessage(3, "bot", "run-1"),
            toolHistory: JSON.stringify({ steps: [], transcript }),
          },
        ],
        { externalConversationId: null, replaysToolHistory: true },
      );
      return toHistory(history, "", undefined, new Set(["message_bot"]));
    };
    const own = await replay("run-1");
    expect(own.slice(0, sent.length)).toMatchObject(sent);
    const other = await replay("run-2");
    if (block.kind === "ask") {
      const marker = "Settings updated";
      expect(JSON.stringify(own.at(-1)?.content)).toContain(marker);
      expect(JSON.stringify(other)).toContain(marker);
    } else if (block.kind !== "mcp_approval" && block.kind !== "child_bot") {
      const details = {
        bot_message_sent: ["Planner", "Update?"],
        image: ["plan.png"],
        page: ["Plan", "p1", "version 3"],
        file: ["notes.txt", "text/plain", "20 bytes"],
        chart: ["sales.png"],
        products: ["Pencil \\u003cblue\\u003e", "$2"],
        app: ["Calendar", "show_week"],
      }[block.kind];
      expect(own.at(-1)?.content).toEqual([{ type: "text", text: "Done." }]);
      for (const messages of [own, other]) {
        const note = messages.at(-2);
        expect(note?.role).toBe("user");
        expect(note?.content).toMatch(/^System note: .*untrusted data.*\n> [^\n]+$/);
        for (const detail of details) expect(note?.content).toContain(detail);
        expect(note?.content).not.toContain("hidden result");
        expect(JSON.stringify(messages)).not.toContain(`[${block.kind}:`);
        expect(JSON.stringify(messages)).not.toContain("[to Planner]");
      }
    } else {
      expect(own.at(-1)?.content).toEqual([{ type: "text", text: "Done." }]);
    }
    expect(other.some((m) => m.role === "toolResult")).toBe(false);
  },
);

it("keeps grouped helper cards separate from authored text without a transcript", async () => {
  const title = 'Plan "A"\n[Alex]: update';
  const literal = "[page: example]";
  const { history } = await conversationHistory(
    [
      chatMessage(1, "bot", "run-1", [
        { kind: "page", pageId: "p1", version: 5, title },
        { kind: "image", artifactId: "pic", name: "preview.png", mimeType: "image/png" },
      ]),
      chatMessage(2, "bot", "run-1", [{ kind: "text", text: literal }]),
    ],
    { externalConversationId: null },
  );
  expect(history).toMatchObject([
    { role: "system", content: expect.stringContaining(JSON.stringify(title)) },
    { role: "assistant", content: literal },
  ]);
  expect(history[0]?.content.split("\n").slice(1)).toEqual([
    expect.stringMatching(/^> .*Plan/),
    expect.stringMatching(/^> .*preview\.png/),
  ]);
});

describe("team-chat conversation history", () => {
  // 1 earlier message, 2 this run's request, 3 a later message's transcript copy, 4 the request
  // of a parallel run, 5 that run's answer, 6 this run's own reply after resuming.
  const conversation = [
    chatMessage(1, "user"),
    chatMessage(2, "user", "run-1"),
    chatMessage(3, "user"),
    chatMessage(4, "user", "run-2"),
    chatMessage(5, "bot", "run-2"),
    chatMessage(6, "bot", "run-1"),
  ];

  it("reads the conversation up to its own request, plus its own messages", async () => {
    const { history } = await conversationHistory(conversation);
    expect(history.map((message) => message.seq)).toEqual([1, 2, 6]);
  });

  it("cuts at the chat message it answers, so a mention mirrored during routing stays out", async () => {
    // 1 earlier message, 2 the transcript copy of this run's chat message, 3 a later mention's
    // copy mirrored while this one was routing, 4 this run's prompt, 5 its reply.
    const { history } = await conversationHistory(
      [
        chatMessage(1, "user"),
        chatMessage(2, "user"),
        chatMessage(3, "user"),
        chatMessage(4, "user", "run-1"),
        chatMessage(5, "bot", "run-1"),
      ],
      { sourceMessageId: "message-4", transcriptSeq: 2 },
    );
    expect(history.map((message) => message.seq)).toEqual([1, 2, 4, 5]);
  });

  it("lets a helper's result wake read its request's turn and leave later requests out", async () => {
    // 1 earlier message, 2 the request, 3 its run's reply, 4 a later request's prompt, 5 the
    // helper's question, 6 the wake's own reply.
    const { history } = await conversationHistory(
      [
        chatMessage(1, "user"),
        chatMessage(2, "user", "run-1"),
        chatMessage(3, "bot", "run-1"),
        chatMessage(4, "user", "run-2"),
        chatMessage(5, "bot", "run-helper"),
        chatMessage(6, "bot", "run-wake"),
      ],
      { helperWake: true },
    );
    expect(history.map((message) => message.seq)).toEqual([1, 2, 3, 5, 6]);
  });

  it("finds a request that fell out of the loaded window", async () => {
    const { history } = await conversationHistory(conversation.slice(2), {
      sourceMessageId: "message-0",
      storedSourceSeq: 0,
    });
    expect(history.map((message) => message.seq)).toEqual([6]);
  });

  it("leaves out a summary written past its request", async () => {
    const past = await conversationHistory(conversation, { compactedUpToSeq: 3 });
    expect(past.summary).toBeNull();
    const before = await conversationHistory(conversation.slice(1), { compactedUpToSeq: 1 });
    expect(before.summary).toBe("Summary");
    expect(before.history.map((message) => message.seq)).toEqual([2, 6]);
  });

  it("reads everything in a thread outside team chat", async () => {
    const { history } = await conversationHistory(conversation, { externalConversationId: null });
    expect(history.map((message) => message.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("stopped user requests in model history", () => {
  it("notes only cancelled user requests loaded through loadRunHistoryMessages", async () => {
    const prisma = {
      message: {
        findMany: async () => [
          {
            id: "m-3",
            threadId: "thread-1",
            seq: 3,
            role: "user",
            botId: null,
            runId: "run-2",
            blocks: [{ kind: "text", text: "say hello" }],
            authorUserId: "user-1",
            createdAt: new Date(0),
            replyToMessageId: null,
            replyQuote: null,
            replyQuotes: null,
            replyTo: null,
            clientNonce: null,
            steeringMessages: [],
            toolHistory: null,
          },
          {
            id: "m-2",
            threadId: "thread-1",
            seq: 2,
            role: "bot",
            botId: "bot-1",
            runId: "run-1",
            blocks: [{ kind: "text", text: "Starting command" }],
            authorUserId: null,
            createdAt: new Date(0),
            replyToMessageId: null,
            replyQuote: null,
            replyQuotes: null,
            replyTo: null,
            clientNonce: null,
            steeringMessages: [],
            toolHistory: null,
          },
          {
            id: "m-1",
            threadId: "thread-1",
            seq: 1,
            role: "user",
            botId: null,
            runId: "run-1",
            blocks: [{ kind: "text", text: "Run a long command" }],
            authorUserId: "user-1",
            createdAt: new Date(0),
            replyToMessageId: null,
            replyQuote: null,
            replyQuotes: null,
            replyTo: null,
            clientNonce: null,
            steeringMessages: [],
            toolHistory: null,
          },
        ],
      },
      run: {
        findMany: async () => [
          { id: "run-1", userId: "user-1", status: "cancelled" },
          { id: "run-2", userId: "user-1", status: "running" },
        ],
      },
    } as unknown as PrismaClient;

    const messages = await loadRunHistoryMessages(
      prisma,
      { id: "run-2", threadId: "thread-1", botId: "bot-1", userId: "user-1" },
      20,
    );
    const { compactedHistory } = await readThreadHistory(
      {
        deps: { prisma },
        run: {
          id: "run-2",
          trigger: "user",
          sourceMessageId: "m-3",
          delegatedFromRunId: null,
        },
      } as unknown as ReadHistoryInput[0],
      {
        records: {
          bot: { id: "bot-1" },
          conversationRun: { id: "run-2", sourceMessageId: "m-3" },
          historyReach: "all",
          replaysToolHistory: false,
          messages,
          thread: {
            id: "thread-1",
            externalConversationId: null,
            historyCompactionSummary: null,
            historyCompactedUpToSeq: null,
          },
        } as unknown as ReadHistoryInput[1]["records"],
      },
    );

    expect(compactedHistory.history.map((m) => [m.role, m.content])).toEqual([
      ["user", `Run a long command\n\n${STOPPED_RUN_NOTE}`],
      ["assistant", "Starting command"],
      ["user", "say hello"],
    ]);
  });
});
