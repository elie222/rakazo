import type { AssistantMessage, Context, Model, ToolCall } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { isConversationalRun } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { approvalPausedToolResult } from "../../../approvals/approval-effect.js";
import { checkpointAnswerHistory } from "../../../runs/assembly/checkpoint-answer-history.js";
import { readThreadHistory } from "../../../runs/assembly/run-assembly-history.js";
import { claimRunSteering } from "../../../runs/turn/run-turn-images.js";
import {
  bridgeToolDefinitions,
  builtinAgentTools,
} from "../../../tools/builtin.tool-definition.js";

const fake = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: () => ({
    getModel: (provider: string, id: string) => ({
      provider,
      id,
      name: id,
      api: "openai-completions",
      baseUrl: "https://models.invalid/v1",
      reasoning: false,
      input: ["text", "image"],
      contextWindow: 32768,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    streamSimple: (...args: unknown[]) => fake.stream(...args),
  }),
}));
vi.mock("../models/pi-local-provider.js", () => ({
  registerLocalProvider: (models: unknown) => models,
}));
vi.mock("../models/pi-openai-compatible-provider.js", () => ({
  OPENAI_COMPATIBLE_PROVIDER_ID: "openai-compatible",
  registerOpenAiCompatibleCatalog: (models: unknown) => models,
  registerOpenAiCompatibleRuntime: (models: unknown) => models,
}));

import { PiAgentRuntime } from "../pi-runtime.js";
import { releaseToolCallBudget } from "../tools/pi-runtime-tools.js";

/**
 * Each model call answers with the next step: a call to list_files at `path`, a question for
 * "ask", or the reply.
 */
function script(steps: Array<string | undefined>) {
  fake.stream.mockImplementation((target: Model<"openai-completions">) => {
    if (steps.length === 0) throw new Error("Unexpected model call");
    const path = steps.shift();
    const call: Pick<ToolCall, "name" | "arguments"> =
      path === "ask"
        ? { name: "ask_user", arguments: { question: "Which plan?", options: ["Basic", "Pro"] } }
        : { name: "list_files", arguments: { path: path ?? "" } };
    const message: AssistantMessage = {
      role: "assistant",
      api: target.api,
      provider: target.provider,
      model: target.id,
      content: path
        ? [{ type: "toolCall", id: `call-${path}`, ...call }]
        : [{ type: "text", text: "Done." }],
      stopReason: path ? "toolUse" : "stop",
      timestamp: 1,
      usage: {
        input: 4,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 6,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const stream = new AssistantMessageEventStream();
    stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
    stream.end(message);
    return stream;
  });
}

function request(stopping: AbortController, stopAt?: string): AgentRunRequest {
  return {
    botId: "bot",
    threadId: "thread",
    runId: `yield-run-${Math.random()}`,
    prompt: "Look through the folders",
    instructions: "",
    history: [],
    tools: builtinAgentTools.filter((tool) => ["list_files", "ask_user"].includes(tool.name)),
    model: { provider: "test", id: "main", apiKey: "fake-key" },
    yieldSignal: stopping.signal,
    executeTool: vi.fn(async (_name: string, args: Record<string, unknown>) => {
      // The process starts stopping while this step's tool call is running.
      if (args.path === stopAt) stopping.abort();
      return { entries: [`${args.path}/file.txt`] };
    }),
  };
}

/** Runs the turn; its executor hands the run back when asked unless `handBack` is false. */
async function run(input: AgentRunRequest, handBack = true) {
  const events: AgentRuntimeEvent[] = [];
  for await (const event of new PiAgentRuntime().run(input, {})) {
    events.push(event);
    if (event.type === "yielded") event.answer(handBack);
  }
  return events;
}

const calledPaths = (input: AgentRunRequest) =>
  vi.mocked(input.executeTool!).mock.calls.map(([, args]) => args.path);

beforeEach(() => {
  fake.stream.mockReset();
});

describe("a turn whose process starts stopping", () => {
  it("verifies the resumed main request when a computer model is available", async () => {
    const input = request(new AbortController(), "a");
    input.model.cacheCapabilities = { scope: "account", retentionMs: 300_000, minimumTokens: 1 };
    input.contextStrategy = "retrieval";
    input.computerModel = { provider: "test", id: "computer", apiKey: "fake-key" };
    script(["a", undefined]);
    const yielded = (await run(input)).find((event) => event.type === "yielded");
    const decisions: unknown[] = [];
    const runtime = new PiAgentRuntime({
      onContextDecision: (decision) => decisions.push(decision.turnReuse),
    });
    for await (const event of runtime.run(
      { ...input, yieldSignal: undefined, turnCheckpoint: yielded?.checkpoint },
      {},
    )) {
      expect(event.type).not.toBe("error");
    }
    expect(decisions[0]).toMatchObject({ resumed: true, reason: "matched" });
  });

  it("hands back after the step in flight, and resumes with the next model call", async () => {
    const stopping = new AbortController();
    const input = request(stopping, "a");
    input.model.cacheCapabilities = { scope: "account", retentionMs: 300_000, minimumTokens: 1 };
    input.sourceMessageId = "ask";
    input.history = [{ id: "old", role: "user", content: "Earlier request" }];
    script(["a", "b", undefined]);

    const events = await run(input);
    const yielded = events.find((event) => event.type === "yielded");
    expect(yielded).toBeDefined();
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(fake.stream).toHaveBeenCalledTimes(1);
    expect(calledPaths(input)).toEqual(["a"]);

    // Another process resumes the run from the turn the first one saved.
    const transcripts: string[] = [];
    const resumed = {
      sourceMessageId: input.sourceMessageId,
      onTranscript: (value: string) => {
        transcripts.push(value);
      },
      ...request(new AbortController()),
      model: input.model,
      history: input.history,
      runId: input.runId,
      turnCheckpoint: yielded?.type === "yielded" ? yielded.checkpoint : undefined,
    };
    const resumedEvents = await run(resumed);

    // The finished step is not repeated: the next model call already has its result.
    expect(calledPaths(resumed)).toEqual(["b"]);
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]).not.toContain("Earlier request");
    expect(JSON.parse(transcripts[0]!)).toMatchObject({
      represents: ["ask"],
      cache: { count: expect.any(Number), digest: expect.any(String) },
      messages: [
        { role: "user", content: [{ text: input.prompt }] },
        { role: "assistant" },
        { role: "toolResult", toolCallId: "call-a" },
        { role: "assistant" },
        { role: "toolResult", toolCallId: "call-b" },
        { role: "assistant" },
      ],
    });
    expect(fake.stream).toHaveBeenCalledTimes(3);
    const nextCall = fake.stream.mock.calls[1]![1] as Context;
    expect(nextCall.messages.at(-1)).toMatchObject({
      role: "toolResult",
      toolCallId: "call-a",
    });
    expect(resumedEvents.at(-1)).toEqual({ type: "done", text: "Done." });
  });

  it("keeps the original request and tool result when new steering follows an approval", async () => {
    const input = request(new AbortController(), "a");
    input.sourceMessageId = "ask";
    input.history = [{ id: "old", role: "user", content: "Earlier request" }];
    script(["a", undefined]);
    const yielded = (await run(input)).find((event) => event.type === "yielded");
    const transcripts: string[] = [];
    await run({
      ...request(new AbortController()),
      runId: input.runId,
      sourceMessageId: input.sourceMessageId,
      turnCheckpoint: yielded?.checkpoint,
      history: [
        ...input.history,
        {
          id: "card",
          role: "assistant",
          content: "Approved",
          turn: { runId: input.runId, kind: "approval" },
        },
        { id: "routine-notice", role: "system", content: "" },
      ],
      claimSteering: async (seen) =>
        seen.length
          ? []
          : [{ id: "steer", messageId: "new", text: "Also check c", origin: "user" }],
      onTranscript: (value) => {
        transcripts.push(value);
      },
    });
    expect(JSON.parse(transcripts[0]!)).toMatchObject({
      represents: ["ask", "new"],
      messages: [
        { role: "user", content: [{ text: input.prompt }] },
        { role: "assistant" },
        { role: "toolResult", toolCallId: "call-a" },
        { role: "user", content: expect.stringContaining("Also check c") },
        { role: "assistant" },
      ],
    });
  });

  it("hands back after a step during which an earlier shell command finished", async () => {
    const stopping = new AbortController();
    const input = request(stopping);
    const shell = deferred<{ stdout: string; stderr: string; code: number }>();
    input.executeTool = vi.fn(async (_name, args, _id, _route, observer) => {
      if (args.path === "a") observer?.onShellStillRunning?.(shell.promise);
      if (args.path === "b") {
        shell.resolve({ stdout: "built", stderr: "", code: 0 });
        stopping.abort();
      }
      return { entries: [`${args.path}/file.txt`] };
    });
    script(["a", "b", undefined]);

    const events = await run(input);
    const yielded = events.find((event) => event.type === "yielded");
    expect(yielded).toBeDefined();
    expect(fake.stream).toHaveBeenCalledTimes(2);

    // The shell's output was read here, so it travels with the saved turn.
    await run({
      ...request(new AbortController()),
      runId: input.runId,
      turnCheckpoint: yielded?.type === "yielded" ? yielded.checkpoint : undefined,
    });
    const nextCall = fake.stream.mock.calls[2]![1] as Context;
    expect(JSON.stringify(nextCall.messages.at(-1))).toContain("stdout:\\nbuilt");
  });

  it("does not repeat a mid-turn message the saved turn already holds", async () => {
    const stopping = new AbortController();
    const input = request(stopping, "b");
    const steering = {
      id: "steer-1",
      messageId: "message-1",
      text: "Also check c",
      origin: "user",
    };
    // Claimed rows stay tied to the run, so every later claim of a fresh attempt returns them.
    let claims = 0;
    input.claimSteering = vi.fn(async () => (++claims === 2 ? [steering as never] : []));
    script(["a", "b", undefined]);

    const events = await run(input);
    const yielded = events.find((event) => event.type === "yielded");
    expect(yielded).toBeDefined();

    await run({
      ...request(new AbortController()),
      runId: input.runId,
      turnCheckpoint: yielded?.type === "yielded" ? yielded.checkpoint : undefined,
      claimSteering: vi.fn(async (seen: string[]) => (seen.length ? [] : [steering as never])),
    });
    const nextCall = fake.stream.mock.calls[2]![1] as Context;
    const mentions = nextCall.messages.filter((message) =>
      JSON.stringify(message.content).includes("Also check c"),
    );
    expect(mentions).toHaveLength(1);
  });

  it("counts the saved turn's tool calls toward the per-turn limit on another process", async () => {
    vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "3");
    try {
      const input = request(new AbortController(), "b");
      script(["a", "b", "c", "d", undefined]);
      const events = await run(input);
      const yielded = events.find((event) => event.type === "yielded");
      expect(yielded).toBeDefined();
      // Another process holds no in-memory budget for the run.
      releaseToolCallBudget(input.runId, false);

      const resumed = { ...request(new AbortController()), runId: input.runId };
      const resumedEvents = await run({
        ...resumed,
        turnCheckpoint: yielded?.type === "yielded" ? yielded.checkpoint : undefined,
      });

      // The fourth call is past the saved count's budget: refused, so the model answers instead.
      expect(calledPaths(resumed)).toEqual(["c"]);
      expect(resumedEvents.at(-1)).toEqual({ type: "done", text: "Done." });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("goes on in this process when the hand-back fails", async () => {
    const input = request(new AbortController(), "a");
    script(["a", "b", undefined]);

    const events = await run(input, false);

    expect(events.filter((event) => event.type === "yielded")).toHaveLength(1);
    expect(calledPaths(input)).toEqual(["a", "b"]);
    expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
  });

  it("finishes a turn whose last step is in flight instead of handing it back", async () => {
    const stopping = new AbortController();
    stopping.abort();
    const input = request(stopping);
    script([undefined]);

    const events = await run(input);

    expect(events.some((event) => event.type === "yielded")).toBe(false);
    expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
  });
});

it("counts a question the turn paused on toward the per-turn limit on another process", async () => {
  vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "2");
  try {
    const input = request(new AbortController());
    let checkpoint = "";
    input.onCheckpoint = async (capture) => {
      checkpoint = capture();
    };
    script(["a", "ask", "b", "c", undefined]);
    expect(await run(input)).toContainEqual(expect.objectContaining({ type: "ask" }));
    releaseToolCallBudget(input.runId, false);

    const resumed = { ...request(new AbortController()), runId: input.runId };
    const events = await run({
      ...resumed,
      turnCheckpoint: checkpoint,
      resumeToolResult: { content: [{ type: "text", text: "a" }] },
    });

    expect(calledPaths(resumed)).toEqual([]);
    expect(events).toContainEqual({
      type: "progress",
      text: "Stopped: more than 2 tool calls in one turn.",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("runs every step of a turn whose process is not stopping", async () => {
  const input = request(new AbortController());
  script(["a", "b", undefined]);

  const events = await run(input);

  expect(events.some((event) => event.type === "yielded")).toBe(false);
  expect(calledPaths(input)).toEqual(["a", "b"]);
  expect(fake.stream).toHaveBeenCalledTimes(3);
  expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
});

it.each(["user", "routine", "follow_up", "helper"])(
  "deduplicates answer history across successive questions in a %s run",
  async (trigger) => {
    const input = request(new AbortController());
    if (trigger === "user") input.sourceMessageId = "source";
    let checkpoint = "";
    input.onCheckpoint = async (capture) => {
      checkpoint = capture();
    };
    script(["ask", "ask", undefined]);
    expect(await run(input)).toContainEqual(expect.objectContaining({ type: "ask" }));
    const answer = "Use the garden entrance";
    // Background tasks deliberately keep a cumulative task prompt. Preserve that contract.
    const firstResult = isConversationalRun(trigger)
      ? answer
      : `${input.prompt}\n\nWhich?\nAnswer: ${answer}`;
    const card = {
      id: "ask-card",
      threadId: "thread",
      runId: input.runId,
      role: "bot",
      botId: "bot",
      seq: 1,
      steeringMessages: [],
      blocks: [
        {
          kind: "ask",
          text: "Which?",
          actions: [
            { id: "a", label: "a" },
            { id: "b", label: "b" },
          ],
          status: "answered",
          answer,
          answerMessageId: "typed-answer",
        },
      ],
    };
    const reply = {
      id: "typed-answer",
      threadId: "thread",
      runId: input.runId,
      role: "user",
      seq: 2,
      steeringMessages: [],
      blocks: [{ kind: "text", text: answer }],
    };
    const parts = {
      turnCheckpoint: checkpoint,
      records: {
        bot: { id: "bot" },
        thread: { id: "thread", historyCompactionSummary: null, historyCompactedUpToSeq: null },
        historyWindow: { messages: [reply, card], excludedExternalChatCount: 0 },
        historyReach: "all",
        replaysToolHistory: true,
      },
    };
    const history = await readThreadHistory(
      {
        run: {
          id: input.runId,
          trigger,
          userId: "user",
          spaceId: "space",
          threadId: "thread",
          botId: "bot",
        },
        deps: {
          prisma: {
            message: { findMany: vi.fn(async () => [card]) },
            thread: { findUniqueOrThrow: async () => parts.records.thread },
          },
        },
      } as never,
      parts as never,
    );
    const projected = await checkpointAnswerHistory(
      { message: { findMany: vi.fn(async () => [card]) } } as never,
      { id: input.runId, threadId: "thread", botId: "bot" },
      history.compactedHistory.history,
      [reply, card],
      false,
    );
    await run({
      ...request(new AbortController()),
      runId: input.runId,
      sourceMessageId: input.sourceMessageId,
      turnCheckpoint: checkpoint,
      onCheckpoint: async (capture) => {
        checkpoint = capture();
      },
      resumeToolResult: {
        content: [{ type: "text", text: firstResult }],
        historyMessageIds: projected.representedMessageIds,
      },
      history: projected.history,
    });
    expect(JSON.parse(checkpoint).historyMessageIds).toEqual(
      expect.arrayContaining(["ask-card", "typed-answer"]),
    );
    const nextCall = fake.stream.mock.calls[1]![1] as Context;
    const mentions = nextCall.messages.filter((message) =>
      JSON.stringify(message.content).includes(answer),
    );
    expect(mentions).toEqual([
      expect.objectContaining({
        role: "toolResult",
        toolName: "ask_user",
        content: [{ type: "text", text: firstResult }],
      }),
    ]);
    const secondAnswer = "Bring the blue folder";
    const secondResult = isConversationalRun(trigger)
      ? secondAnswer
      : `${firstResult}\n\nWhich?\nAnswer: ${secondAnswer}`;
    const secondCard = {
      ...card,
      id: "second-card",
      blocks: card.blocks.map((block) => ({
        ...block,
        answer: secondAnswer,
        answerMessageId: "second-answer",
      })),
    };
    const secondReply = {
      ...reply,
      id: "second-answer",
      blocks: [{ kind: "text", text: secondAnswer }],
    };
    const secondHistory = [
      ...history.compactedHistory.history,
      { id: secondCard.id, role: "assistant" as const, content: `Which? Answer: ${secondAnswer}` },
      { id: secondReply.id, role: "user" as const, content: secondAnswer },
    ];
    const secondProjection = await checkpointAnswerHistory(
      { message: { findMany: vi.fn(async () => [card, secondCard]) } } as never,
      { id: input.runId, threadId: "thread", botId: "bot" },
      secondHistory,
      [reply, card, secondReply, secondCard],
      false,
    );
    const transcripts: string[] = [];
    await run({
      ...request(new AbortController()),
      runId: input.runId,
      sourceMessageId: input.sourceMessageId,
      onTranscript: (value) => {
        transcripts.push(value);
      },
      turnCheckpoint: checkpoint,
      resumeToolResult: {
        content: [{ type: "text", text: secondResult }],
        historyMessageIds: secondProjection.representedMessageIds,
      },
      history: secondProjection.history,
    });
    if (trigger === "user") {
      expect(JSON.parse(transcripts[0]!).represents).toEqual([
        "source",
        "ask-card",
        "typed-answer",
        "second-card",
        "second-answer",
      ]);
    } else expect(transcripts).toHaveLength(0);
    const lastCall = fake.stream.mock.calls[2]![1] as Context;
    const results = [firstResult, secondResult];
    for (const text of [answer, secondAnswer]) {
      expect(
        lastCall.messages.filter((message) => JSON.stringify(message.content).includes(text)),
      ).toEqual(
        results
          .filter((result) => result.includes(text))
          .map((result) =>
            expect.objectContaining({
              role: "toolResult",
              toolName: "ask_user",
              content: [{ type: "text", text: result }],
            }),
          ),
      );
    }
  },
);

it("keeps a resumed answer's steered image and file without repeating its text", async () => {
  const input = request(new AbortController());
  let checkpoint = "";
  input.onCheckpoint = async (capture) => {
    checkpoint = capture();
  };
  script(["ask", undefined]);
  await run(input);
  const answer = "Use this entrance plan";
  const card = {
    id: "card",
    blocks: [
      {
        kind: "ask",
        text: "Which?",
        status: "answered",
        answer,
        answerMessageId: "answer",
        actions: [
          { id: "a", label: "a" },
          { id: "b", label: "b" },
        ],
      },
    ],
  };
  const blocks: MessageBlock[] = [
    { kind: "text", text: answer },
    {
      kind: "image",
      artifactId: "image",
      name: "entrance.png",
      mimeType: "image/png",
      imageHandling: "confirm",
    },
    { kind: "file", artifactId: "file", name: "entrance.txt", mimeType: "text/plain", size: 3 },
  ];
  const projection = await checkpointAnswerHistory(
    { message: { findMany: vi.fn(async () => [card]) } } as never,
    { id: input.runId, threadId: "thread", botId: "bot" },
    [{ id: "card", role: "assistant", content: `Which? Answer: ${answer}` }],
    [{ id: "answer", threadId: "thread", role: "user", blocks }],
    false,
  );
  const data = new Uint8Array([1, 2, 3]);
  const deps = {
    events: {
      claimSteering: vi.fn(async ({ seenIds }: { seenIds: string[] }) =>
        seenIds.length
          ? []
          : [{ id: "steering", messageId: "answer", origin: "user", text: answer, blocks }],
      ),
    },
    prisma: {
      artifact: {
        findMany: vi.fn(async () => [
          {
            id: "image",
            storageKey: "image",
            name: "entrance.png",
            mimeType: "image/png",
            size: 3,
          },
          { id: "file", storageKey: "file", name: "entrance.txt", mimeType: "text/plain", size: 3 },
        ]),
      },
    },
    artifacts: { get: vi.fn(async () => data) },
  };
  const pendingFiles: MessageBlock[][] = [];
  await run({
    ...request(new AbortController()),
    runId: input.runId,
    turnCheckpoint: checkpoint,
    history: projection.history,
    resumeToolResult: {
      content: [{ type: "text", text: answer }],
      historyMessageIds: projection.representedMessageIds,
    },
    claimSteering: (seenIds) =>
      claimRunSteering(
        deps as never,
        {
          runId: input.runId,
          threadId: "thread",
          botId: "bot",
          leaseOwner: "worker",
          leaseFence: 1,
        },
        seenIds,
        {
          operationId: input.runId,
          traceId: "trace",
          spaceId: "space",
          userId: "user",
          botId: "bot",
          runId: input.runId,
          signal: new AbortController().signal,
        },
        pendingFiles,
        { hasImages: false, resumeAnswerReplyContexts: projection.answerReplyContexts },
      ),
  });
  const nextCall = fake.stream.mock.calls[1]![1] as Context;
  expect(
    nextCall.messages.filter((message) => JSON.stringify(message.content).includes(answer)),
  ).toEqual([expect.objectContaining({ role: "toolResult", toolName: "ask_user" })]);
  expect(nextCall.messages).toContainEqual(
    expect.objectContaining({
      role: "user",
      content: expect.arrayContaining([
        expect.objectContaining({ type: "text", text: expect.stringContaining("entrance.txt") }),
        { type: "image", data: Buffer.from(data).toString("base64"), mimeType: "image/png" },
      ]),
    }),
  );
  expect(pendingFiles).toEqual([blocks]);
});

it("keeps the resumed ask_user choice after pre-checkpoint thread history (rakazo #8232)", async () => {
  // Attempt 1 is a routine strategic-initiative check-in with no thread history:
  // its checkpoint records an empty historyMessageIds set and ends on the
  // pending ask_user call.
  const first = request(new AbortController());
  first.prompt = "Daily check-in: pick a city for the initiative";
  first.history = [];
  let checkpoint = "";
  first.onCheckpoint = async (capture) => {
    checkpoint = capture();
  };
  script(["ask", undefined]);
  const firstEvents = await run(first);
  expect(firstEvents).toContainEqual(expect.objectContaining({ type: "ask" }));
  expect((JSON.parse(checkpoint) as { historyMessageIds?: string[] }).historyMessageIds).toEqual(
    [],
  );

  // On resume the assembly layer loads the thread's pre-existing turns (seq 10-12)
  // and projects the answered ask card and the typed answer out of history.
  const preCheckpointHistory: AgentRunRequest["history"] = [
    { id: "old-user-a", role: "user", content: "Question A: what is the quarterly target?" },
    { id: "old-bot-a", role: "assistant", content: "Answer A: the quarterly target is 100." },
    { id: "old-routine", role: "assistant", content: "Scheduled routine reply before the card." },
  ];
  const choiceText = "Selected choice choice-1: Berlin";
  await run({
    ...request(new AbortController()),
    runId: first.runId,
    prompt: first.prompt,
    turnCheckpoint: checkpoint,
    resumeToolResult: {
      content: [{ type: "text", text: choiceText }],
      historyMessageIds: ["ask-card", "choice-answer"],
    },
    history: preCheckpointHistory,
  });

  // One model call for the first run's ask, one for the resumed continue.
  expect(fake.stream).toHaveBeenCalledTimes(2);
  const resumedContext = fake.stream.mock.calls.at(-1)![1] as Context;
  const messages = resumedContext.messages;
  const choiceResult = messages.find(
    (message) =>
      message.role === "toolResult" &&
      message.toolName === "ask_user" &&
      message.toolCallId === "call-ask",
  );
  expect(choiceResult).toBeDefined();
  expect(JSON.stringify(choiceResult?.content)).toContain("Berlin");
  const choiceIndex = messages.indexOf(choiceResult!);
  const staleQuestionIndex = messages.findIndex(
    (message) => message.role === "user" && JSON.stringify(message.content).includes("Question A"),
  );
  expect(staleQuestionIndex).toBeGreaterThanOrEqual(0);
  // The choice is the active trailing turn; the already-answered older user
  // message must not be left as the final turn the model answers.
  expect(messages.at(-1)?.role).toBe("toolResult");
  expect(choiceIndex).toBeGreaterThan(staleQuestionIndex);
});

it("keeps the resumed ask_user choice when newer turns arrived while the card waited (rakazo #8232)", async () => {
  // A regular card whose first run already represented the earlier thread
  // history (non-empty checkpoint historyMessageIds); while the card waited,
  // an intervening user/bot exchange completed in the thread.
  const first = request(new AbortController());
  first.sourceMessageId = "source";
  first.history = [
    { id: "old-user-a", role: "user", content: "Question A: what is the quarterly target?" },
    { id: "old-bot-a", role: "assistant", content: "Answer A: the quarterly target is 100." },
  ];
  let checkpoint = "";
  first.onCheckpoint = async (capture) => {
    checkpoint = capture();
  };
  script(["ask", undefined]);
  const firstEvents = await run(first);
  expect(firstEvents).toContainEqual(expect.objectContaining({ type: "ask" }));
  const saved = JSON.parse(checkpoint) as { historyMessageIds?: string[] };
  expect(saved.historyMessageIds).toEqual(expect.arrayContaining(["old-user-a", "old-bot-a"]));

  const choiceText = "Selected choice choice-1: Seoul";
  // On resume the assembly projection only carries the intervening turns;
  // the pre-card history is already owned by the restored checkpoint.
  const interveningHistory: AgentRunRequest["history"] = [
    {
      id: "intervening-user",
      role: "user",
      content: "A new message arrived while the card waited.",
    },
    { id: "intervening-bot", role: "assistant", content: "The bot replied to the new message." },
  ];
  const onTranscript = vi.fn();
  await run({
    ...request(new AbortController()),
    sourceMessageId: first.sourceMessageId,
    onTranscript,
    runId: first.runId,
    history: interveningHistory,
    turnCheckpoint: checkpoint,
    resumeToolResult: {
      content: [{ type: "text", text: choiceText }],
      historyMessageIds: ["ask-card", "choice-answer"],
    },
  });

  expect(onTranscript).not.toHaveBeenCalled();
  expect(fake.stream).toHaveBeenCalledTimes(2);
  const resumedContext = fake.stream.mock.calls.at(-1)![1] as Context;
  const lastMessage = resumedContext.messages.at(-1)!;
  const lastText = JSON.stringify(lastMessage.content);
  // The choice must be the trailing turn the model acts on; the intervening
  // user message must not be left as the final unanswered turn.
  expect(lastMessage.role).toBe("user");
  expect(lastText).toContain("Seoul");
  expect(lastText).not.toContain("A new message arrived while the card waited");
  expect(
    resumedContext.messages.some(
      (message) => message.role === "toolResult" && message.toolName === "ask_user",
    ),
  ).toBe(true);
});

it.each([
  ["approved", { entries: ["a/file.txt"] }],
  ["denied", { denied: true }],
  ["expired", { denied: true, expired: true }],
])("keeps to its own request when an approval is %s after a later exchange", async (_, outcome) => {
  const first = request(new AbortController());
  first.sourceMessageId = "request-a";
  first.history = [
    { id: "old", role: "user", content: "Earlier request" },
    { id: "request-a", role: "user", content: "[from Planner] Check folder a" },
  ];
  let checkpoint = "";
  let capture: (() => string) | undefined;
  first.onCheckpoint = async (fn) => {
    capture = fn;
  };
  first.executeTool = vi.fn(async () => {
    checkpoint = capture!();
    return approvalPausedToolResult();
  });
  script(["a"]);
  await run(first);

  script([undefined]);
  const resumed = request(new AbortController());
  resumed.executeTool = vi.fn(async () => outcome);
  await run({
    ...resumed,
    runId: first.runId,
    sourceMessageId: first.sourceMessageId,
    turnCheckpoint: checkpoint,
    history: [
      ...first.history,
      { id: "request-b", role: "user", content: "[from Reviewer] Does search work?" },
      { id: "answer-b", role: "assistant", content: "Search works." },
    ],
  });

  // The paused call runs once, with its saved arguments, before the model continues.
  expect(resumed.executeTool).toHaveBeenCalledTimes(1);
  expect(calledPaths(resumed)).toEqual(["a"]);
  const { messages } = fake.stream.mock.calls.at(-1)![1] as Context;
  const last = JSON.stringify(messages.at(-1));
  expect(messages.at(-1)?.role).toBe("user");
  expect(last).toContain("Check folder a");
  expect(last).not.toContain("Does search work?");
});

it.each([
  {
    tool: "ask_user" as const,
    pause: "ask" as const,
    args: { question: "Which plan?", options: ["Basic", "Pro"] },
    stored: "object" as const,
  },
  {
    tool: "ask_user" as const,
    pause: "ask" as const,
    args: { question: "Which plan?", options: ["Basic", "Pro"] },
    stored: "inner-json" as const,
  },
  {
    tool: "ask_user" as const,
    pause: "ask" as const,
    args: { question: "Which plan?", options: ["Basic", "Pro"] },
    stored: "wrapper-json" as const,
  },
  {
    tool: "request_takeover" as const,
    pause: "takeover" as const,
    args: { reason: "Sign in" },
    stored: "object" as const,
  },
  {
    tool: "request_takeover" as const,
    pause: "takeover" as const,
    args: { reason: "Sign in" },
    stored: "inner-json" as const,
  },
])(
  "treats a use_tool-wrapped $tool ($stored arguments) as already answered on resume",
  async ({ tool, pause, args, stored }) => {
    const useTool = bridgeToolDefinitions("", false).find(
      (candidate) => candidate.name === "use_tool",
    );
    if (!useTool) throw new Error("use_tool missing");
    const first = request(new AbortController());
    first.tools = [
      ...first.tools,
      ...builtinAgentTools.filter((candidate) => candidate.name === "request_takeover"),
      useTool,
    ];
    first.history = [{ id: "old-user", role: "user", content: "Start the plan." }];
    let checkpoint = "";
    first.onCheckpoint = async (capture) => {
      checkpoint = capture();
    };
    const steps = ["call", "done"];
    fake.stream.mockImplementation((target: Model<"openai-completions">) => {
      const step = steps.shift();
      if (!step) throw new Error("Unexpected model call");
      const message: AssistantMessage = {
        role: "assistant",
        api: target.api,
        provider: target.provider,
        model: target.id,
        content:
          step === "call"
            ? [
                {
                  type: "toolCall",
                  id: "call-wrapped",
                  name: "use_tool",
                  arguments: { name: tool, arguments: args } as unknown as ToolCall["arguments"],
                },
              ]
            : [{ type: "text", text: "Done." }],
        stopReason: step === "call" ? "toolUse" : "stop",
        timestamp: 1,
        usage: {
          input: 4,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 6,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      const stream = new AssistantMessageEventStream();
      stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
      stream.end(message);
      return stream;
    });

    const firstEvents = await run(first);
    expect(firstEvents.filter((event) => event.type === pause)).toHaveLength(1);
    const saved = JSON.parse(checkpoint) as {
      toolCallCount?: number;
      pendingToolCallId: string;
      messages: Array<{
        role: string;
        content?: Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>;
      }>;
    };
    expect(saved.toolCallCount).toBe(1);
    const pending = saved.messages
      .flatMap((message) => (message.role === "assistant" ? (message.content ?? []) : []))
      .find((part) => part.type === "toolCall" && part.id === saved.pendingToolCallId);
    expect(pending).toMatchObject({ name: "use_tool", arguments: { name: tool } });
    const resumedCheckpoint = storeWrappedArguments(checkpoint, stored);
    releaseToolCallBudget(first.runId, false);

    const choiceText = "Selected choice choice-1: Basic";
    const resumedEvents = await run({
      ...request(new AbortController()),
      runId: first.runId,
      prompt: first.prompt,
      tools: first.tools,
      history: [
        { id: "later-bot", role: "assistant", content: "A later reply while the card waited." },
      ],
      turnCheckpoint: resumedCheckpoint,
      resumeToolResult: {
        content: [{ type: "text", text: choiceText }],
        historyMessageIds: ["ask-card", "choice-answer"],
      },
    });

    expect(resumedEvents.filter((event) => event.type === pause)).toHaveLength(0);
    expect(fake.stream).toHaveBeenCalledTimes(2);
    expect(resumedEvents.at(-1)).toEqual({ type: "done", text: "Done." });
    const resumedContext = fake.stream.mock.calls.at(-1)![1] as Context;
    const lastMessage = resumedContext.messages.at(-1)!;
    expect(lastMessage.role).toBe("toolResult");
    expect(lastMessage).toMatchObject({ toolName: "use_tool", toolCallId: "call-wrapped" });
    expect(JSON.stringify(lastMessage.content)).toContain(choiceText);
    expect(JSON.stringify(resumedContext.messages)).not.toContain(
      "A later reply while the card waited.",
    );
  },
);

/** How a resumed checkpoint holds the use_tool payload the model already sent. */
function storeWrappedArguments(
  checkpoint: string,
  stored: "object" | "inner-json" | "wrapper-json",
) {
  if (stored === "object") return checkpoint;
  const saved = JSON.parse(checkpoint) as {
    messages: Array<{ role: string; content?: Array<{ type?: string; arguments?: unknown }> }>;
  };
  for (const message of saved.messages) {
    if (message.role !== "assistant" || !message.content) continue;
    for (const part of message.content) {
      if (part.type !== "toolCall" || !part.arguments || typeof part.arguments !== "object")
        continue;
      const wrapper = part.arguments as { name?: unknown; arguments?: unknown };
      if (stored === "inner-json") wrapper.arguments = JSON.stringify(wrapper.arguments);
      else part.arguments = JSON.stringify(wrapper);
    }
  }
  return JSON.stringify(saved);
}

describe("quota handback", () => {
  function quotaFailure(text = "") {
    fake.stream.mockImplementationOnce((target: Model<"openai-completions">) => {
      const error: AssistantMessage = {
        role: "assistant",
        api: target.api,
        provider: target.provider,
        model: target.id,
        content: [],
        stopReason: "error",
        errorMessage: "429: You have reached your ChatGPT usage limit. Retry-After: 7200",
        timestamp: Date.now(),
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      const stream = new AssistantMessageEventStream();
      if (text) {
        const partial: AssistantMessage = {
          ...error,
          content: [{ type: "text", text }],
          stopReason: "stop",
          errorMessage: undefined,
        };
        stream.push({ type: "start", partial: { ...partial, content: [] } });
        stream.push({
          type: "text_delta",
          contentIndex: 0,
          delta: text,
          partial,
        });
        error.content = partial.content;
      }
      stream.push({ type: "error", reason: "error", error });
      stream.end(error);
      return stream;
    });
  }

  it("resumes a quota-exhausted run without replaying completed tools", async () => {
    const input = { ...request(new AbortController()), allowQuotaWait: true };

    script(["a"]);
    const toolResponse = fake.stream.getMockImplementation()!;

    // Capture the first successful tool response, then reject the next call.
    const firstStream = toolResponse({
      api: "openai-completions",
      provider: "test",
      id: "main",
    } as Model<"openai-completions">);

    fake.stream.mockImplementationOnce(() => firstStream);
    quotaFailure();

    const events = await run(input);
    const yielded = events.find((event) => event.type === "yielded");

    expect(yielded?.retryAt).toBeGreaterThan(Date.now() + 3600000);
    if (yielded?.type !== "yielded") throw new Error("Expected handback");
    expect(calledPaths(input)).toEqual(["a"]);

    fake.stream.mockReset();
    script(["b", undefined]);

    const resumed = {
      ...request(new AbortController()),
      model: { ...input.model, id: "replacement" },
      runId: input.runId,
      turnCheckpoint: yielded.checkpoint,
    };

    const resumedEvents = await run(resumed);
    expect(fake.stream.mock.calls[0]?.[0].id).toBe("replacement");
    expect(calledPaths(resumed)).toEqual(["b"]);
    expect(resumedEvents.at(-1)).toEqual({ type: "done", text: "Done." });
  });

  it("joins a partial answer after a switch", async () => {
    const input = { ...request(new AbortController()), allowQuotaWait: true };
    quotaFailure("First. ");
    const pause = (await run(input)).find((event) => event.type === "yielded");
    if (!pause) throw new Error("Expected handback");
    quotaFailure("Second. ");
    const again = (await run({ ...input, turnCheckpoint: pause.checkpoint })).find(
      (event) => event.type === "yielded",
    );
    if (!again) throw new Error("Expected another handback");
    expect(JSON.parse(again.checkpoint).messages).toHaveLength(
      JSON.parse(pause.checkpoint).messages.length,
    );
    script([undefined]);
    const events = await run({
      ...input,
      model: { ...input.model, id: "replacement" },
      turnCheckpoint: again.checkpoint,
    });
    expect(events.at(-1)).toEqual({ type: "done", text: "First. Second. Done." });
  });
});
