import { once } from "node:events";
import { createServer } from "node:http";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { WRAP_UP_PROMPT } from "../../runs/assembly/continuation.prompt.js";
import { HELPER_RUN_LIMITS } from "../../tasks/background-helpers.js";
import { estimateContextTokens } from "../context/context-selection.js";
import { PiAgentRuntime } from "./pi-runtime.js";
import { WRAP_UP_STOPPED_NOTE } from "./tools/pi-runtime-tools.js";

function chunk(delta: Record<string, unknown>, finishReason: string) {
  return `data: ${JSON.stringify({
    id: "fixture",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\ndata: [DONE]\n\n`;
}

/**
 * A model with a wide window that reads one more page each step until it is told to finish,
 * or forever. Records each request's estimated input tokens.
 */
async function pagingModel(options: { heedsWrapUp: boolean; pagesPerStep?: number }) {
  const sentTokens: number[] = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      request.resume();
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const part of request) raw += String(part);
    const { messages } = JSON.parse(raw) as { messages: unknown[] };
    const step = sentTokens.length;
    sentTokens.push(estimateContextTokens(messages));
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      options.heedsWrapUp && raw.includes(JSON.stringify(WRAP_UP_PROMPT).slice(1, -1))
        ? chunk({ role: "assistant", content: "Read pages 0 to 59; the rest are unread." }, "stop")
        : chunk(
            {
              role: "assistant",
              tool_calls: Array.from({ length: options.pagesPerStep ?? 1 }, (_, index) => ({
                index,
                id: `call-${step}-${index}`,
                type: "function",
                function: { name: "read_page", arguments: JSON.stringify({ page: step }) },
              })),
            },
            "tool_calls",
          ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture endpoint unavailable");
  return {
    sentTokens,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: async () => {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
  };
}

async function runHelper(baseUrl: string) {
  const executeTool = vi.fn(async (_name: string, args: Record<string, unknown>) => ({
    page: args.page,
    // Each page is as large as a tool result may be when it enters the transcript.
    text: `page ${args.page} `.padEnd(11_500, "report text "),
  }));
  const request: AgentRunRequest = {
    botId: "fixture-bot",
    threadId: "fixture-thread",
    runId: "fixture-helper-run",
    prompt: "Read the whole report and summarize it.",
    instructions: "Use tools when useful.",
    history: [],
    usageOperationKind: "subagent",
    ...HELPER_RUN_LIMITS,
    tools: [
      {
        name: "read_page",
        description: "Read one page of the report.",
        inputSchema: {
          type: "object",
          properties: { page: { type: "number" } },
          required: ["page"],
        },
        readOnly: true,
      },
    ],
    executeTool,
    model: {
      provider: "openai-compatible",
      id: "fixture",
      baseUrl,
      allowPrivateEndpoint: true,
      contextWindow: 1_000_000,
    },
  };
  const events: AgentRuntimeEvent[] = [];
  for await (const event of new PiAgentRuntime().run(request, {
    signal: AbortSignal.timeout(30_000),
  })) {
    events.push(event);
  }
  return { events, executeTool };
}

it("keeps a long helper loop on a wide model under its context budget and ends it with a result", async () => {
  const model = await pagingModel({ heedsWrapUp: true });
  try {
    const { events, executeTool } = await runHelper(model.baseUrl);

    expect(executeTool).toHaveBeenCalledTimes(HELPER_RUN_LIMITS.wrapUpAfterToolCalls);
    expect(model.sentTokens).toHaveLength(HELPER_RUN_LIMITS.wrapUpAfterToolCalls + 1);
    expect(Math.max(...model.sentTokens)).toBeLessThanOrEqual(
      HELPER_RUN_LIMITS.contextBudgetTokens,
    );
    expect(events.at(-1)).toEqual({
      type: "done",
      text: "Read pages 0 to 59; the rest are unread.",
    });
  } finally {
    await model.close();
  }
});

it("ends a helper that keeps calling tools after it was told to finish", async () => {
  const model = await pagingModel({ heedsWrapUp: false });
  try {
    const { events, executeTool } = await runHelper(model.baseUrl);

    expect(executeTool).toHaveBeenCalledTimes(HELPER_RUN_LIMITS.wrapUpAfterToolCalls);
    expect(model.sentTokens).toHaveLength(HELPER_RUN_LIMITS.wrapUpAfterToolCalls + 1);
    expect(events.at(-1)).toEqual({ type: "done", text: WRAP_UP_STOPPED_NOTE });
  } finally {
    await model.close();
  }
});

it("runs no more tool calls than a helper allows when one step asks for several", async () => {
  const model = await pagingModel({ heedsWrapUp: true, pagesPerStep: 7 });
  try {
    const { executeTool } = await runHelper(model.baseUrl);

    expect(executeTool).toHaveBeenCalledTimes(HELPER_RUN_LIMITS.wrapUpAfterToolCalls);
  } finally {
    await model.close();
  }
});
