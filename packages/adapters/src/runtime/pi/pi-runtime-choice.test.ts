import type { AgentRuntimeEvent, ConnectorTool } from "@rakazo/adapter-kit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fakeAgentState = vi.hoisted(() => ({
  question: "Which city should I use?" as string,
  options: ["Berlin", "Seoul", "Toronto"],
  detail: undefined as string | undefined,
  more: undefined as unknown,
  narration: "",
  viaUseTool: false,
  tools: [] as Array<{
    name: string;
    prepareArguments?: (args: unknown) => Record<string, unknown>;
    execute: (toolCallId: string, params: Record<string, unknown>) => Promise<unknown>;
  }>,
}));

vi.mock("@earendil-works/pi-agent-core", () => ({
  Agent: class FakeAgent {
    state = { errorMessage: undefined, messages: [] };
    private readonly tools: typeof fakeAgentState.tools;

    constructor(options: { initialState: { tools: typeof fakeAgentState.tools } }) {
      this.tools = options.initialState.tools;
      fakeAgentState.tools = this.tools;
    }

    private listener?: (event: {
      type: "message_update";
      assistantMessageEvent: { type: "text_delta"; delta: string };
    }) => Promise<void>;

    subscribe(listener: NonNullable<FakeAgent["listener"]>) {
      this.listener = listener;
    }

    async prompt() {
      if (fakeAgentState.narration) {
        await this.listener?.({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: fakeAgentState.narration },
        });
      }
      const askUser = this.tools.find((tool) => tool.name === "ask_user");
      if (!askUser) throw new Error("ask_user tool missing");
      // The real agent prepares the model's arguments before executing them.
      const first = { question: fakeAgentState.question, options: fakeAgentState.options };
      const raw = {
        questions: Array.isArray(fakeAgentState.more) ? [first, ...fakeAgentState.more] : [first],
        ...(fakeAgentState.detail === undefined ? {} : { detail: fakeAgentState.detail }),
      };
      if (fakeAgentState.viaUseTool) {
        const useTool = this.tools.find((tool) => tool.name === "use_tool");
        if (!useTool) throw new Error("use_tool tool missing");
        const call = { name: "ask_user", arguments: raw };
        await useTool.execute("call-choice-1", useTool.prepareArguments?.(call) ?? call);
        return;
      }
      const args = askUser.prepareArguments?.(raw) ?? raw;
      await askUser.execute("call-choice-1", args);
    }

    async waitForIdle() {}

    abort() {}
  },
}));

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: () => ({
    getModel: (_provider: string, modelId: string) =>
      modelId === "choice-pi-model" ? { provider: "test", id: modelId } : undefined,
    streamSimple: () => {
      throw new Error("the fake agent must not call a provider");
    },
  }),
}));

vi.mock("./models/pi-local-provider.js", () => ({
  registerLocalProvider: (models: unknown) => models,
}));

vi.mock("./models/pi-openai-compatible-provider.js", () => ({
  OPENAI_COMPATIBLE_PROVIDER_ID: "openai-compatible",
  registerOpenAiCompatibleCatalog: (models: unknown) => models,
  registerOpenAiCompatibleRuntime: (models: unknown) => models,
}));

import { builtinAgentTools } from "../../tools/builtin.tool-definition.js";
import { PiAgentRuntime } from "./pi-runtime.js";

const choiceTool: ConnectorTool = {
  name: "ask_user",
  description: "Ask a short multiple-choice question",
  inputSchema: {
    type: "object",
    properties: {
      detail: { type: "string" },
      question: { type: "string" },
      options: { type: "array", items: { type: "string" } },
    },
    required: ["question", "options"],
  },
};

const runContext = {
  operationId: "choice-pi",
  traceId: "choice-pi",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

const runRequest = {
  botId: "bot",
  threadId: "thread",
  runId: "run",
  prompt: "ask me which city to use",
  instructions: "Use ask_user for a short list of options.",
  history: [],
  tools: [choiceTool],
  model: { provider: "test", id: "choice-pi-model" },
};

describe("Pi choice asks", () => {
  beforeEach(() => {
    fakeAgentState.tools = [];
    fakeAgentState.options = ["Berlin", "Seoul", "Toronto"];
    fakeAgentState.detail = undefined;
    fakeAgentState.more = undefined;
    fakeAgentState.viaUseTool = false;
    fakeAgentState.narration = "";
    fakeAgentState.question = "Which city should I use?";
  });

  it("emits a tappable ask and stops without a finished-work fallback", async () => {
    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];

    for await (const event of runtime.run(runRequest, runContext)) events.push(event);

    expect(events).toContainEqual({
      type: "ask",
      text: "Which city should I use?",
      actions: [
        { id: "choice-1", label: "Berlin" },
        { id: "choice-2", label: "Seoul" },
        { id: "choice-3", label: "Toronto" },
      ],
    });
    expect(
      events.some((event) => event.type === "text" && event.text.includes("I finished the work.")),
    ).toBe(false);
  });

  it("asks several questions on one card with option ids unique across it", async () => {
    fakeAgentState.more = [
      { question: "Which days?", multiple: true, options: ["Monday", "Tuesday"], detail: "x" },
    ];
    const events: AgentRuntimeEvent[] = [];
    for await (const event of new PiAgentRuntime().run(runRequest, runContext)) events.push(event);
    expect(events).toContainEqual({
      type: "ask",
      text: "1. Which city should I use?\n2. Which days?",
      questions: [
        {
          text: "Which city should I use?",
          options: [
            { id: "choice-1", label: "Berlin" },
            { id: "choice-2", label: "Seoul" },
            { id: "choice-3", label: "Toronto" },
          ],
        },
        {
          text: "Which days?",
          multiple: true,
          options: [
            { id: "choice-4", label: "Monday" },
            { id: "choice-5", label: "Tuesday" },
          ],
        },
      ],
    });
  });

  it.each([false, true])("records no detail of a later question, via use_tool: %s", async (via) => {
    fakeAgentState.viaUseTool = via;
    fakeAgentState.more = [
      { question: "Which day?", options: ["Monday", "Tuesday"], detail: "token sk-test-1" },
    ];
    const events: AgentRuntimeEvent[] = [];
    // A deferred tool exposes use_tool, through which the model names ask_user.
    const deferred = builtinAgentTools.filter((tool) => tool.name === "schedule_cancel");
    const tools = [choiceTool, ...(via ? deferred : [])];
    for await (const event of new PiAgentRuntime().run({ ...runRequest, tools }, runContext))
      events.push(event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool",
        name: "ask_user",
        args: expect.objectContaining({
          questions: [
            { question: "Which city should I use?", options: ["Berlin", "Seoul", "Toronto"] },
            { question: "Which day?", options: ["Monday", "Tuesday"] },
          ],
        }),
      }),
    );
    expect(JSON.stringify(events)).not.toContain("sk-test-1");
  });

  it.each([
    [{ question: "Which day?", options: ["Monday"] }, "two to four unique"],
    [{ question: " ", options: ["Monday", "Tuesday"] }, "requires a question"],
    [{ question: "placeholder", options: ["x", "y"] }, "actual question"],
    [{ question: "Should I send this draft?", options: ["Yes", "No"] }, "Include it in detail"],
  ])("checks a later question like the first: %j", async (question, message) => {
    fakeAgentState.more = [question];
    const events: AgentRuntimeEvent[] = [];
    await expect(async () => {
      for await (const event of new PiAgentRuntime().run(runRequest, runContext))
        events.push(event);
    }).rejects.toThrow(message);
    expect(events.some((event) => event.type === "ask")).toBe(false);
  });

  it("carries the content the user is deciding on as the ask's detail", async () => {
    fakeAgentState.question = "Send this email?";
    fakeAgentState.detail = "To: person@example.test\nSubject: Hello\n\nThe draft body.";
    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];

    for await (const event of runtime.run(runRequest, runContext)) events.push(event);

    expect(events).toContainEqual({
      type: "ask",
      text: "Send this email?",
      detail: "To: person@example.test\nSubject: Hello\n\nThe draft body.",
      actions: [
        { id: "choice-1", label: "Berlin" },
        { id: "choice-2", label: "Seoul" },
        { id: "choice-3", label: "Toronto" },
      ],
    });
  });

  it.each([
    { question: "Shall I send the letter like this?", detail: undefined },
    { question: "Should I send this draft?", detail: "  " },
  ])(
    "rejects an ask that omits the content for review: $question",
    async ({ question, detail }) => {
      fakeAgentState.question = question;
      fakeAgentState.detail = detail;
      const runtime = new PiAgentRuntime();
      const events: AgentRuntimeEvent[] = [];

      await expect(async () => {
        for await (const event of runtime.run(runRequest, runContext)) events.push(event);
      }).rejects.toThrow("Include it in detail and call ask_user again.");
      expect(events.some((event) => event.type === "ask")).toBe(false);
    },
  );

  it("allows a confirmation after the draft was narrated", async () => {
    fakeAgentState.question = "Should I send this draft?";
    fakeAgentState.narration = "The draft body.";
    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];

    for await (const event of runtime.run(runRequest, runContext)) events.push(event);

    expect(events.filter(({ type }) => type === "text" || type === "ask")).toEqual([
      { type: "text", text: "The draft body." },
      expect.objectContaining({ type: "ask", text: "Should I send this draft?" }),
    ]);
  });

  it("rejects a blank question instead of posting a card nobody can answer", async () => {
    fakeAgentState.question = " ";
    fakeAgentState.options = ["ok", "ok2"];
    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];

    await expect(async () => {
      for await (const event of runtime.run(runRequest, runContext)) events.push(event);
    }).rejects.toThrow("reply exactly NO_RESPONSE instead");
    expect(events.some((event) => event.type === "ask")).toBe(false);
  });

  it("rejects schema filler instead of pausing the run on it", async () => {
    fakeAgentState.question = "placeholder";
    fakeAgentState.options = ["x", "y"];
    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];

    await expect(async () => {
      for await (const event of runtime.run(runRequest, runContext)) events.push(event);
    }).rejects.toThrow("ask_user needs the actual question and choices");
    expect(events.some((event) => event.type === "ask")).toBe(false);
  });

  it("rejects an empty choice set before emitting an ask", async () => {
    fakeAgentState.options = [];
    const runtime = new PiAgentRuntime();
    const events: AgentRuntimeEvent[] = [];

    await expect(async () => {
      for await (const event of runtime.run(runRequest, runContext)) events.push(event);
    }).rejects.toThrow("ask_user requires two to four unique, non-empty options");
    expect(events.some((event) => event.type === "ask")).toBe(false);
  });
});
