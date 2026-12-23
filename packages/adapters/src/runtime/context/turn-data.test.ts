import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { currentTurnDataPrompt } from "../../runs/assembly/run-instructions.prompt.js";
import { createRuntimeContextPolicy } from "./runtime-context.js";
import { TURN_DATA_UNCHANGED } from "./runtime-context.prompt.js";
import { shareTurnData } from "./turn-data.js";

const first = "Memory one. ".repeat(100);
const second = "Memory two. ".repeat(100);
const pad = "Open task. ".repeat(100);

function prompt(memory: string | undefined, scratchpad = pad): Message {
  return {
    role: "user",
    content: `Continue.\n\n${currentTurnDataPrompt(memory, scratchpad)}`,
    timestamp: 1,
  };
}
const replayed = (message: Message) => Object.assign({ ...message }, { rakazoHistory: true });
function data(message: Message | undefined) {
  return JSON.parse(String(message?.content).split("(JSON):\n")[1]!);
}

describe("shareTurnData", () => {
  /** Sends each value as its own turn, replaying the earlier turns as they were sent. */
  function turns(...values: (string | undefined)[]): Message[] {
    let history: Message[] = [];
    for (const value of values) {
      const messages = [...history, prompt(value)];
      history = shareTurnData(messages, messages).map(replayed);
    }
    return history;
  }

  it("sends a value in full only when the newest earlier copy differs", () => {
    const sent = turns(first, first, first, second, first, undefined, first).map(
      (message) => data(message).durableMemory,
    );
    expect(sent).toEqual([
      first,
      TURN_DATA_UNCHANGED,
      TURN_DATA_UNCHANGED,
      second,
      first,
      null,
      first,
    ]);
  });

  it("decides memory and scratchpad separately", () => {
    const messages = [replayed(prompt(first)), prompt(second)];
    expect(data(shareTurnData(messages, messages)[1])).toEqual({
      durableMemory: second,
      openScratchpad: TURN_DATA_UNCHANGED,
    });
  });

  it("writes the value out again once its copy is no longer sent", () => {
    const source = [...turns(first, first), prompt(first)];
    expect(data(shareTurnData(source.slice(1), source).at(-1)).durableMemory).toBe(first);
    // A resumed run starts from the prompt as it was sent, with the note already in it.
    const resumed = shareTurnData(source, source);
    expect(data(resumed.at(-1)).durableMemory).toBe(TURN_DATA_UNCHANGED);
    expect(data(shareTurnData(resumed.slice(1), resumed).at(-1)).durableMemory).toBe(first);
  });
});

describe("turn data during a run", () => {
  const model = {
    id: "synthetic-model",
    provider: "synthetic-provider",
    baseUrl: "https://synthetic.invalid",
    contextWindow: 24_000,
    maxTokens: 1_000,
  } as Model<Api>;

  const tools = ["read_history", "search_history"].map((name) => ({
    name,
    description: name,
    parameters: { type: "object", properties: {} },
  }));

  /** The run's first two requests, with one tool result of `size` repeats between them. */
  function run(size: number) {
    // Both prompts read the same, so only the history mark tells them apart.
    const start = [replayed(prompt(first)), prompt(first)];
    const policy = createRuntimeContextPolicy({
      botId: "bot",
      threadId: "turn-data",
      runId: "run",
      instructions: "Stable instructions",
      prompt: String(start[1]!.content),
      history: [],
      tools,
      executeTool: async () => "",
      model: { provider: "synthetic-provider", id: "synthetic-model" },
    } as unknown as AgentRunRequest);
    const step = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call", name: "shell", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "call",
        toolName: "shell",
        content: [{ type: "text", text: "Step output. ".repeat(size) }],
        isError: false,
        timestamp: 1,
      },
    ] as unknown as Message[];
    const send = (messages: Message[]) =>
      policy.prepareContext({ systemPrompt: "", messages, tools: [] } as Context, model, 1_000)
        .messages;
    return { before: send(start), after: send([...start, ...step]), policy };
  }

  it("extends the earlier request while the copy is still sent", () => {
    const { before, after } = run(100);
    expect(data(before[0]).durableMemory).toBe(first);
    expect(data(before[1]).durableMemory).toBe(TURN_DATA_UNCHANGED);
    expect(after.slice(0, 2)).toEqual(before);
  });

  // At the first size the full value takes the copy's place; at the second it needs a new selection.
  it.each([5520, 5600])("restores the value within the window after a %i-line result", (size) => {
    const { before, after, policy } = run(size);
    expect(data(before[1]).durableMemory).toBe(TURN_DATA_UNCHANGED);
    const live = after.find((message) => !("rakazoHistory" in message));
    expect(data(live).durableMemory).toBe(first);
    expect(policy.getDecision()!.estimatedInputTokens).toBeLessThanOrEqual(23_000);
  });
});
