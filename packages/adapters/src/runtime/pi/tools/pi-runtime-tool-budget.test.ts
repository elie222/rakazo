import type { Model } from "@earendil-works/pi-ai";
import type { AgentRunRequest, ConnectorTool } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { approvalPausedToolResult } from "../../../approvals/approval-effect.js";
import type { ToolHost } from "./pi-runtime-tools.js";
import { releaseToolCallBudget, toAgentTools, toolCallBudgetFor } from "./pi-runtime-tools.js";

const connector: ConnectorTool = {
  name: "get_comments",
  description: "Get comments",
  inputSchema: { type: "object", properties: {} },
  route: { connectorId: "example", toolName: "get_comments" },
};

function hostWithLimit(limit: number, abortTurn: () => void): ToolHost {
  const config = { provider: "test", id: "test" };
  const model = {} as Model<"openai-completions">;
  const models = {} as ToolHost["models"];
  const executeTool: AgentRunRequest["executeTool"] = vi.fn(async () => ({ ok: true }));
  return {
    request: {
      runId: "budget-run",
      botId: "test-bot",
      threadId: "test-thread",
      model: config,
      prompt: "Read the comments.",
      instructions: "",
      history: [],
      tools: [connector],
      executeTool,
    },
    activeModel: { config, model, models, apiKey: undefined },
    models,
    model,
    apiKey: undefined,
    queue: { push: () => {}, fail: () => {}, close: () => {}, async *iterate() {} },
    toolCallBudget: { count: 0, exceeded: false, limit, inFlight: 0 },
    toolCallSeq: { value: 0 },
    providerToolCallIds: new Map(),
    abortTurn,
    signal: new AbortController().signal,
    pausePending: false,
    pendingShells: [],
    modelResponses: 1,
  };
}

const texts = (content: unknown) =>
  (content as Array<{ type: string; text?: string }>).map((part) => part.text ?? "").join("\n");

describe("tool-call budget", () => {
  it("lets the model answer after the limit before stopping the turn", async () => {
    const abortTurn = vi.fn();
    const host = hostWithLimit(4, abortTurn);
    const tool = toAgentTools([connector], host).find((each) => each.name === connector.name)!;

    expect(texts((await tool.execute("1", {})).content)).not.toContain("tool calls left");
    expect(texts((await tool.execute("2", {})).content)).toContain("2 of 4 tool calls left");
    await tool.execute("3", {});
    expect(texts((await tool.execute("4", {})).content)).toContain("0 of 4 tool calls left");

    // Past the limit in the same response: refused with a request to answer, turn kept.
    const refused = await tool.execute("5", {});
    expect(texts(refused.content)).toContain("Reply now");
    expect(host.request.executeTool).toHaveBeenCalledTimes(4);
    expect(abortTurn).not.toHaveBeenCalled();

    // A later response that still calls tools stops the turn as before.
    host.modelResponses = 2;
    const skipped = await tool.execute("6", {});
    expect(texts(skipped.content)).toBe("Skipped: tool-call limit reached.");
    expect(host.toolCallBudget.exceeded).toBe(true);
    expect(abortTurn).toHaveBeenCalled();
  });

  it("stops a response that keeps calling tools after the refusal", async () => {
    const abortTurn = vi.fn();
    const host = hostWithLimit(1, abortTurn);
    const tool = toAgentTools([connector], host).find((each) => each.name === connector.name)!;
    await tool.execute("1", {});
    for (let call = 0; call < 5; call += 1) await tool.execute(`refused-${call}`, {});
    expect(abortTurn).not.toHaveBeenCalled();
    await tool.execute("one-too-many", {});
    expect(abortTurn).toHaveBeenCalled();
  });

  it("reports zero calls left when a parallel batch exceeds the limit", async () => {
    const host = hostWithLimit(3, vi.fn());
    const gate = deferred();
    host.request.executeTool = vi.fn(async () => {
      await gate.promise;
      return { ok: true };
    });
    const tool = toAgentTools([connector], host).find((each) => each.name === connector.name)!;
    const batch = Promise.all(["a", "b", "c"].map((id) => tool.execute(id, {})));
    const refused = await tool.execute("extra", {});
    expect(texts(refused.content)).toContain("Reply now");
    gate.resolve();
    for (const result of await batch)
      expect(texts(result.content)).toContain("0 of 3 tool calls left");
  });

  it("counts an approved call once when the same process resumes it at the limit", async () => {
    const runId = "resume-at-limit";
    vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "3");
    try {
      const first = hostWithLimit(3, vi.fn());
      first.toolCallBudget = toolCallBudgetFor(runId, 2);
      first.request.executeTool = async () => approvalPausedToolResult();
      let savedCount = 0;
      first.captureCheckpoint = async () => {
        savedCount = first.toolCallBudget.count;
      };
      const pending = toAgentTools([connector], first).find(
        (each) => each.name === connector.name,
      )!;
      await pending.execute("pending", {});
      expect(first.pausePending).toBe(true);
      releaseToolCallBudget(runId, true);

      const resumed = hostWithLimit(3, vi.fn());
      resumed.toolCallBudget = toolCallBudgetFor(runId, savedCount);
      const tool = toAgentTools([connector], resumed).find((each) => each.name === connector.name)!;
      await tool.execute("pending", {});
      expect(resumed.request.executeTool).toHaveBeenCalledOnce();
      expect((await tool.execute("another", {})).details).toMatchObject({ skipped: true });
      expect(resumed.request.executeTool).toHaveBeenCalledOnce();
    } finally {
      releaseToolCallBudget(runId, false);
      vi.unstubAllEnvs();
    }
  });

  it("gives a resumed turn already past its limit no second refusal window", async () => {
    vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "2");
    try {
      releaseToolCallBudget("resumed-run", false);
      const budget = toolCallBudgetFor("resumed-run", 3);
      const abortTurn = vi.fn();
      const host = { ...hostWithLimit(2, abortTurn), toolCallBudget: budget };
      const tool = toAgentTools([connector], host).find((each) => each.name === connector.name)!;
      expect(texts((await tool.execute("next", {})).content)).toBe(
        "Skipped: tool-call limit reached.",
      );
      expect(abortTurn).toHaveBeenCalled();
    } finally {
      releaseToolCallBudget("resumed-run", false);
      vi.unstubAllEnvs();
    }
  });
});
