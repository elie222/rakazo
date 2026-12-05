import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOMATED_MESSAGE_LABEL } from "../../messaging/automated-messages.prompt.js";
import { SKILL_NUDGE_PROMPT } from "../../runs/assembly/skill-nudge.prompt.js";
import { serializeTurnCheckpoint } from "../../runs/turn/turn-checkpoint.js";

const providerState = vi.hoisted(() => ({
  models: new Map<string, Record<string, unknown>>(),
  stream: vi.fn(),
}));

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: () => ({
    getModel: (provider: string, id: string) => providerState.models.get(`${provider}/${id}`),
    streamSimple: (...args: unknown[]) => providerState.stream(...args),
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

import { PiAgentRuntime } from "./pi-runtime.js";

const model: Model<"anthropic-messages"> = {
  provider: "anthropic",
  id: "nudge-model",
  name: "nudge-model",
  api: "anthropic-messages",
  baseUrl: "https://models.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
};

function reply(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1000,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1020,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
  };
}

function stream(message: AssistantMessage) {
  const result = new AssistantMessageEventStream();
  result.push({ type: "start", partial: { ...message, content: [] } });
  for (const [contentIndex, part] of message.content.entries()) {
    if (part.type !== "toolCall") continue;
    result.push({ type: "toolcall_start", contentIndex, partial: message });
    result.push({ type: "toolcall_end", contentIndex, toolCall: part, partial: message });
  }
  result.push({
    type: "done",
    reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
    message,
  });
  result.end(message);
  return result;
}

/**
 * Calls the tool at each step, then answers. `skillAt` swaps one step for a skill write so the
 * reset can be observed without a second provider.
 */
function provider(toolCalls: number, skillAt = -1, skillTool = "skill_create") {
  const contexts: Context[] = [];
  providerState.stream.mockImplementation((_model: unknown, context: Context) => {
    contexts.push(structuredClone(context));
    const step = contexts.length - 1;
    const name = step === skillAt ? "use_tool" : "read_file";
    return stream(
      reply(
        step < toolCalls
          ? [
              {
                type: "toolCall",
                id: `call-${step}`,
                name,
                arguments:
                  step === skillAt
                    ? { name: skillTool, arguments: { name: `Skill ${step}` } }
                    : { path: `step-${step}.txt` },
              },
            ]
          : [{ type: "text", text: "Done." }],
      ),
    );
  });
  return contexts;
}

function request(
  withSkillTools = true,
  options: { failSkill?: boolean; allowSilentEmpty?: boolean } = {},
): AgentRunRequest {
  return {
    botId: "bot",
    threadId: "thread",
    runId: "run",
    prompt: "Sort the reports",
    instructions: "Use tools when useful.",
    history: [],
    tools: [
      {
        name: "read_file",
        description: "Read one file.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
        readOnly: true,
      },
      ...(withSkillTools
        ? [
            {
              name: "skill_create",
              description: "Save a reusable procedure.",
              inputSchema: {
                type: "object",
                properties: { name: { type: "string" } },
                required: ["name"],
              },
            },
            {
              name: "skill_update",
              description: "Patch an existing skill.",
              inputSchema: {
                type: "object",
                properties: { name: { type: "string" } },
                required: ["name"],
              },
            },
          ]
        : []),
    ],
    model: { provider: model.provider, id: model.id, apiKey: "fake-key" },
    ...(options.allowSilentEmpty ? { allowSilentEmpty: true } : {}),
    executeTool: vi.fn(async (name: string) => {
      if (name === "skill_create" || name === "skill_update") {
        if (options.failSkill) return { error: "Skill write refused." };
        return { saved: true };
      }
      return {};
    }),
  } as unknown as AgentRunRequest;
}

async function run(input: AgentRunRequest) {
  const events: AgentRuntimeEvent[] = [];
  for await (const event of new PiAgentRuntime().run(input, {
    operationId: "operation",
    traceId: "trace",
    spaceId: "space",
    userId: "user",
    signal: new AbortController().signal,
  })) {
    events.push(event);
  }
  return events;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part && typeof part === "object" && "text" in part ? [String(part.text)] : [],
    )
    .join("");
}

function nudgeTexts(context: Context | undefined): string[] {
  return (
    context?.messages.flatMap((message) =>
      message.role === "user" && textOf(message.content).includes(SKILL_NUDGE_PROMPT)
        ? [textOf(message.content)]
        : [],
    ) ?? []
  );
}

function nudges(context: Context | undefined): number {
  return nudgeTexts(context).length;
}

beforeEach(() => {
  providerState.models.clear();
  providerState.models.set(
    `${model.provider}/${model.id}`,
    model as unknown as Record<string, unknown>,
  );
  providerState.stream.mockReset();
});

describe("skill nudge", () => {
  it("asks for a skill after ten tool calls, not before", async () => {
    const contexts = provider(10);

    const events = await run(request());

    expect(events.at(-1)).toEqual({ type: "done", text: "Done." });
    expect(nudges(contexts[9])).toBe(0);
    expect(nudges(contexts[10])).toBe(1);
    expect(nudgeTexts(contexts[10])[0]?.startsWith(AUTOMATED_MESSAGE_LABEL)).toBe(true);
  });

  it("stops at two reminders in one run", async () => {
    const contexts = provider(30);

    await run(request());

    expect(nudges(contexts[10])).toBe(1);
    expect(nudges(contexts[20])).toBe(2);
    expect(nudges(contexts.at(-1))).toBe(2);
  });

  it("stays quiet when the run cannot save skills", async () => {
    const contexts = provider(12);

    await run(request(false));

    expect(nudges(contexts.at(-1))).toBe(0);
  });

  it("restarts the count after a skill is saved", async () => {
    const contexts = provider(15, 4);

    await run(request());

    expect(nudges(contexts[10])).toBe(0);
    expect(nudges(contexts[15])).toBe(1);
  });

  it("restarts the count after a skill is patched", async () => {
    const contexts = provider(15, 4, "skill_update");

    await run(request());

    expect(nudges(contexts[10])).toBe(0);
    expect(nudges(contexts[15])).toBe(1);
  });

  it("keeps counting when the skill write fails", async () => {
    const contexts = provider(15, 4);

    await run(request(true, { failSkill: true }));

    expect(nudges(contexts[10])).toBe(1);
  });

  it("reminds a resumed run before it answers", async () => {
    const contexts = provider(0);
    const input = request();
    input.turnCheckpoint = serializeTurnCheckpoint({
      version: 1,
      provider: model.provider,
      model: model.id,
      systemPrompt: "Use tools when useful.",
      pendingToolCallId: "pending",
      messages: [
        { role: "user", content: [{ type: "text", text: "Sort the reports" }], timestamp: 0 },
        {
          role: "assistant",
          content: [
            { type: "toolCall", id: "pending", name: "read_file", arguments: { path: "x" } },
          ],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse",
          timestamp: 0,
        },
      ],
      skillNudge: { toolCallsSinceSkill: 10, nudgesSent: 0 },
      executionMode: "sequential",
    });

    await run(input);

    expect(nudges(contexts[0])).toBe(1);
  });

  it("stays quiet in a run that must end silently", async () => {
    const contexts = provider(12);

    await run(request(true, { allowSilentEmpty: true }));

    expect(nudges(contexts.at(-1))).toBe(0);
  });
});
