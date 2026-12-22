import type { Model } from "@earendil-works/pi-ai";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { ToolHost } from "./pi-runtime-tools.js";
export function hostFor(executeTool: AgentRunRequest["executeTool"]): ToolHost {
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
