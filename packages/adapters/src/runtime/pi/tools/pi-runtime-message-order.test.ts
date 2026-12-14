import type { AgentRunRequest, ConnectorTool } from "@autobots/adapter-kit";
import type { Model } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import type { ToolHost } from "./pi-runtime-tools.js";
import { toAgentTools } from "./pi-runtime-tools.js";

const tool = (name: string): ConnectorTool => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: {} },
});

function hostFor(executeTool: AgentRunRequest["executeTool"]): ToolHost {
  const config = { provider: "test", id: "test" };
  const model = {} as Model<"openai-completions">;
  const models = {} as ToolHost["models"];
  return {
    request: {
      runId: "run",
      botId: "bot",
      threadId: "thread",
      model: config,
      prompt: "Plan my trip.",
      instructions: "",
      history: [],
      tools: [],
      executeTool,
    },
    activeModel: { config, model, models, apiKey: undefined },
    models,
    model,
    apiKey: undefined,
    queue: { push: () => {}, fail: () => {}, close: () => {}, async *iterate() {} },
    toolCallBudget: { count: 0, exceeded: false, limit: 0, inFlight: 0 },
    toolCallSeq: { value: 0 },
    providerToolCallIds: new Map(),
    abortTurn: () => {},
    signal: new AbortController().signal,
    pausePending: false,
    pendingShells: [],
  };
}

it("sends messages started together in the order the model wrote them", async () => {
  const sent: string[] = [];
  const delays: Record<string, number> = { "Day 1": 20, "Day 2": 0, "Searching.": 0 };
  const tools = toAgentTools(
    [tool("message_user"), tool("web_search")],
    hostFor(async (name, args) => {
      const label = String(args.message ?? args.query);
      await new Promise((resolve) => setTimeout(resolve, delays[label] ?? 0));
      sent.push(label);
      return { ok: true, name };
    }),
  );
  const byName = (name: string) => tools.find((candidate) => candidate.name === name)!;
  await Promise.all([
    byName("message_user").execute("a", { message: "Day 1" }),
    byName("web_search").execute("b", { query: "Searching." }),
    byName("message_user").execute("c", { message: "Day 2" }),
  ]);
  // Other tools keep running alongside; only messages wait for the one before.
  expect(sent).toEqual(["Searching.", "Day 1", "Day 2"]);
});

it("sends the messages before a question in the same response", async () => {
  const sent: string[] = [];
  const tools = toAgentTools(
    [tool("message_user"), tool("ask_user")],
    hostFor(async (_name, args) => {
      if (args.message === "Day 1") await new Promise((resolve) => setTimeout(resolve, 20));
      sent.push(String(args.message));
      return { ok: true };
    }),
  );
  const byName = (name: string) => tools.find((candidate) => candidate.name === name)!;
  await Promise.all([
    byName("message_user").execute("a", { message: "Day 1" }),
    byName("message_user").execute("b", { message: "Day 2" }),
    byName("ask_user").execute("c", { question: "Which hotel?", options: ["Alfama", "Baixa"] }),
  ]);
  expect(sent).toEqual(["Day 1", "Day 2"]);
});
