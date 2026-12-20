import type { AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fakeAgentState = vi.hoisted(() => ({
  question: "Which city should I use?" as string,
  options: ["Berlin", "Seoul", "Toronto"],
  detail: undefined as string | undefined,
  narration: "",
  selectPhone: false,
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
      const raw = {
        question: fakeAgentState.question,
        options: fakeAgentState.options,
        ...(fakeAgentState.selectPhone
          ? {
              select_phone: true,
              phone_request: {
                name: "phone_app_usage",
                arguments: { app: "Reader" },
                compare_with: ["Other"],
              },
            }
          : {}),
        ...(fakeAgentState.detail === undefined ? {} : { detail: fakeAgentState.detail }),
      };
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

import { selectBuiltinToolsForRun } from "../../runs/tools/run-tool-selection.js";
import { PiAgentRuntime } from "./pi-runtime.js";

const runContext = {
  operationId: "choice-pi",
  traceId: "choice-pi",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

const choiceTools = (deviceDirectory: boolean, phoneAppUsage: boolean) =>
  selectBuiltinToolsForRun({
    graphicalToolsAllowed: false,
    groupId: null,
    trigger: "user",
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
    deviceDirectory,
    phoneAppUsage,
  }).filter((tool) => tool.name === "ask_user");

const runRequest = {
  botId: "bot",
  threadId: "thread",
  runId: "run",
  prompt: "ask me which city to use",
  instructions: "Use ask_user for a short list of options.",
  history: [],
  tools: choiceTools(false, false),
  model: { provider: "test", id: "choice-pi-model" },
};

describe("Pi choice asks", () => {
  beforeEach(() => {
    fakeAgentState.tools = [];
    fakeAgentState.options = ["Berlin", "Seoul", "Toronto"];
    fakeAgentState.detail = undefined;
    fakeAgentState.narration = "";
    fakeAgentState.selectPhone = false;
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

  it("keeps phone choices out of questions without both discovery and usage", () => {
    for (const [ask] of [choiceTools(true, false), choiceTools(false, true)]) {
      expect(ask?.inputSchema.properties).not.toHaveProperty("phone_request");
      expect(ask?.inputSchema.properties).not.toHaveProperty("select_phone");
    }
  });

  it("offers and preserves an explicit phone choice through argument preparation", async () => {
    fakeAgentState.selectPhone = true;
    fakeAgentState.question = "哪台手机？";
    fakeAgentState.options = ["主", "副"];
    const events: AgentRuntimeEvent[] = [];
    const request = { ...runRequest, tools: choiceTools(true, true) };
    for await (const event of new PiAgentRuntime().run(request, runContext)) events.push(event);

    expect(fakeAgentState.tools.find((tool) => tool.name === "ask_user")).toMatchObject({
      parameters: {
        properties: {
          select_phone: { type: "boolean" },
          phone_request: { properties: { compare_with: { type: "array" } } },
        },
      },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "ask",
        selectPhone: true,
        phoneRequest: {
          name: "phone_app_usage",
          arguments: { app: "Reader" },
          compare_with: ["Other"],
        },
      }),
    );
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
