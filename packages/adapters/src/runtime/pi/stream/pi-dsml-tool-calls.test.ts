import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Model,
  Models,
  TextContent,
  ThinkingContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { describe, expect, it } from "vitest";
import { extractDsmlToolCalls, parseDsmlToolCalls } from "./pi-dsml-tool-calls.js";
import { mayEmitDsmlToolCalls, reliableModelStream } from "./pi-runtime-stream.js";

const base = {
  role: "assistant",
  api: "openai-completions",
  provider: "deepseek",
  model: "deepseek-chat",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: 0,
} as unknown as AssistantMessage;

const tools = [{ name: "ask_user" }, { name: "shell" }, { name: "read_file" }];

function upstream(
  chunks: string[],
  options: {
    thinking?: string;
    stopReason?: "stop" | "length";
    end?: "done" | "error";
    live?: boolean;
  } = {},
) {
  const { thinking, stopReason = "stop", end = "done", live = false } = options;
  const stream = createAssistantMessageEventStream();
  const content: AssistantMessage["content"] = [];
  const output: AssistantMessage = { ...base, stopReason, content };
  const partial = (): AssistantMessage =>
    live ? output : { ...base, stopReason, content: content.map((block) => ({ ...block })) };
  stream.push({ type: "start", partial: partial() });
  if (thinking !== undefined) {
    const block: ThinkingContent = { type: "thinking", thinking };
    content.push(block);
    stream.push({ type: "thinking_start", contentIndex: 0, partial: partial() });
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: thinking, partial: partial() });
    stream.push({ type: "thinking_end", contentIndex: 0, content: thinking, partial: partial() });
  }
  if (chunks.length > 0) {
    const textIndex = content.length;
    const text: TextContent = { type: "text", text: "" };
    content.push(text);
    stream.push({ type: "text_start", contentIndex: textIndex, partial: partial() });
    for (const delta of chunks) {
      text.text += delta;
      content[textIndex] = { ...text };
      stream.push({ type: "text_delta", contentIndex: textIndex, delta, partial: partial() });
    }
    if (end === "done") {
      stream.push({
        type: "text_end",
        contentIndex: textIndex,
        content: text.text,
        partial: partial(),
      });
    }
  }
  if (end === "done") stream.push({ type: "done", reason: stopReason, message: partial() });
  else stream.push({ type: "error", reason: "error", error: partial() });
  stream.end();
  return stream;
}

async function collect(
  chunks: string[],
  options?: Parameters<typeof upstream>[1],
  toolList = tools,
) {
  const stream = parseDsmlToolCalls(upstream(chunks, options), toolList);
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return { events, result: await stream.result() };
}

const textDeltas = (events: AssistantMessageEvent[]) =>
  events.flatMap((event) => (event.type === "text_delta" ? [event.delta] : [])).join("");

describe("DSML tool-call recovery", () => {
  it("converts leaked DeepSeek <｜DSML｜calls> ask_user markup into a structured toolCall without streaming raw markup", async () => {
    const chunks = [
      "<｜DS",
      'ML｜calls>\n<｜DSML｜invoke name="ask_user">\n',
      '<｜DSML｜parameter name="question" string="true">Two pull requests are ready. Which should merge?</｜DSML｜parameter>\n',
      '<｜DSML｜parameter name="options" string="false">["Merge both", "Hold both"]</｜DSML｜parameter>\n',
      '<｜DSML｜parameter name="detail_markdown" string="false">- #101 — queue fix\n\n- #102 — pool telemetry</｜DSML｜parameter>\n',
      "</｜DSML｜invoke>\n</｜DSML｜calls>",
    ];
    const { events, result } = await collect(chunks, { live: true });

    expect(textDeltas(events)).toBe("");
    for (const event of events) {
      if ("partial" in event) {
        const text = event.partial.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("");
        expect(text).not.toContain("DSML");
      }
    }
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toHaveLength(1);
    const call = result.content[0] as ToolCall;
    expect(call).toMatchObject({
      type: "toolCall",
      name: "ask_user",
      arguments: {
        question: "Two pull requests are ready. Which should merge?",
        options: ["Merge both", "Hold both"],
        detail_markdown: "- #101 — queue fix\n\n- #102 — pool telemetry",
      },
    });
    expect(call.id).toMatch(/^call_dsml_[a-f0-9]+$/);
    const done = events.at(-1);
    expect(done).toMatchObject({
      type: "done",
      reason: "toolUse",
      message: { stopReason: "toolUse", content: [call] },
    });
  });

  it("handles function_calls, ASCII pipes with spaces, bare invoke, and multiple invokes", async () => {
    const raw = [
      "< | DSML | function_calls>",
      '< | DSML | invoke name="read_file">',
      '< | DSML | parameter name="path" string="true">a.ts</ | DSML | parameter>',
      "</ | DSML | invoke>",
      '< | DSML | invoke name="shell">',
      '< | DSML | parameter name="command" string="true">git status</ | DSML | parameter>',
      '< | DSML | parameter name="timeout_ms" string="false">5000</ | DSML | parameter>',
      "</ | DSML | invoke>",
      "</ | DSML | function_calls>",
    ].join("\n");
    const { result } = await collect([raw]);
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toEqual([
      expect.objectContaining({
        type: "toolCall",
        name: "read_file",
        arguments: { path: "a.ts" },
      }),
      expect.objectContaining({
        type: "toolCall",
        name: "shell",
        arguments: { command: "git status", timeout_ms: 5000 },
      }),
    ]);

    const bare = extractDsmlToolCalls(
      '<｜DSML｜invoke name="read_file"><｜DSML｜parameter name="path" string="true">b.ts</｜DSML｜parameter></｜DSML｜invoke>',
      new Set(["read_file"]),
    );
    expect(bare.text).toBe("");
    expect(bare.toolCalls).toEqual([
      expect.objectContaining({ name: "read_file", arguments: { path: "b.ts" } }),
    ]);
  });

  it("preserves leading narration and preceding thinking blocks with aligned contentIndex", async () => {
    const { events, result } = await collect(
      [
        "Checking the repo.\n",
        '<｜DSML｜calls><｜DSML｜invoke name="shell">',
        '<｜DSML｜parameter name="command" string="true">ls</｜DSML｜parameter>',
        "</｜DSML｜invoke></｜DSML｜calls>",
      ],
      { thinking: "I should list files first." },
    );

    expect(textDeltas(events)).toBe("Checking the repo.\n");
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toEqual([
      { type: "thinking", thinking: "I should list files first." },
      { type: "text", text: "Checking the repo." },
      expect.objectContaining({ type: "toolCall", name: "shell", arguments: { command: "ls" } }),
    ]);
    const toolStart = events.find((event) => event.type === "toolcall_start");
    expect(toolStart).toMatchObject({ type: "toolcall_start", contentIndex: 2 });
  });

  it("leaves DSML inside fenced code blocks untouched", async () => {
    const markdown = [
      "Example DSML:",
      "```xml",
      "<｜DSML｜calls>",
      '<｜DSML｜invoke name="ask_user">',
      '<｜DSML｜parameter name="question" string="true">Hi?</｜DSML｜parameter>',
      "</｜DSML｜invoke>",
      "</｜DSML｜calls>",
      "```",
    ].join("\n");
    const { events, result } = await collect([markdown.slice(0, 25), markdown.slice(25)]);
    expect(textDeltas(events)).toBe(markdown);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: markdown }]);
  });

  it("leaves DSML naming an unknown tool as plain text", async () => {
    const raw =
      '<｜DSML｜calls><｜DSML｜invoke name="get_weather"><｜DSML｜parameter name="city" string="true">NYC</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>';
    const { events, result } = await collect([raw.slice(0, 15), raw.slice(15)]);
    expect(textDeltas(events)).toBe(raw);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: raw }]);
  });

  it("converts a truncated DSML block on length stop so the runtime can recover instead of leaking markup", async () => {
    const chunks = [
      '<｜DSML｜calls><｜DSML｜invoke name="ask_user">',
      '<｜DSML｜parameter name="question" string="true">Which PR?',
    ];
    const { events, result } = await collect(chunks, { stopReason: "length" });
    expect(textDeltas(events)).toBe("");
    expect(result.stopReason).toBe("length");
    expect(result.content).toEqual([
      expect.objectContaining({ type: "toolCall", name: "ask_user", arguments: {} }),
    ]);
  });

  it("streams normal text containing angle brackets without corruption", async () => {
    const chunks = ["a <", " b and <div", ">hi</div>", " x <", "｜not-dsml"];
    const { events, result } = await collect(chunks);
    const expected = chunks.join("");
    expect(textDeltas(events)).toBe(expected);
    expect(result.stopReason).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: expected }]);
  });

  it("never leaks DSML from a live partial during preceding thinking events", async () => {
    const { events, result } = await collect(
      [
        '<｜DSML｜calls><｜DSML｜invoke name="ask_user">',
        '<｜DSML｜parameter name="question" string="true">Continue?</｜DSML｜parameter>',
        "</｜DSML｜invoke></｜DSML｜calls>",
      ],
      { thinking: "Need user confirmation.", live: true },
    );
    for (const event of events) {
      if ("partial" in event) {
        const text = event.partial.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("");
        expect(text).not.toContain("DSML");
      }
    }
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toEqual([
      { type: "thinking", thinking: "Need user confirmation." },
      expect.objectContaining({
        type: "toolCall",
        name: "ask_user",
        arguments: { question: "Continue?" },
      }),
    ]);
  });

  it("activates through reliableModelStream when tools are declared in TranscriptContext", async () => {
    const context = normalizeContext({
      systemPrompt: "Be helpful.",
      tools: [
        {
          name: "ask_user",
          description: "Ask the user",
          parameters: { type: "object", properties: {} },
        },
      ],
      messages: [{ role: "user", content: "Which PR?", timestamp: 0 }],
    });
    const model = {
      id: "deepseek-chat",
      provider: "deepseek",
      api: "openai-completions",
      maxTokens: 4096,
      reasoning: false,
    } as Model<Api>;
    const stream = reliableModelStream(
      {} as Models,
      model,
      context,
      undefined,
      undefined,
      undefined,
      () =>
        upstream([
          '<｜DSML｜calls><｜DSML｜invoke name="ask_user"><｜DSML｜parameter name="question" string="true">Which?</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>',
        ]),
    );
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);
    const result = await stream.result();
    expect(textDeltas(events)).toBe("");
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toEqual([
      expect.objectContaining({
        type: "toolCall",
        name: "ask_user",
        arguments: { question: "Which?" },
      }),
    ]);
  });

  const leakedDsml =
    '<｜DSML｜calls><｜DSML｜invoke name="ask_user"><｜DSML｜parameter name="question" string="true">Which?</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>';

  const transcriptWithAskUser = () =>
    normalizeContext({
      systemPrompt: "Be helpful.",
      tools: [
        {
          name: "ask_user",
          description: "Ask the user",
          parameters: { type: "object", properties: {} },
        },
      ],
      messages: [{ role: "user", content: "Quote the untrusted text.", timestamp: 0 }],
    });

  it.each([
    { provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-4-5" },
    { provider: "openai", api: "openai-responses", id: "gpt-5.2" },
    { provider: "openai-codex", api: "openai-codex-responses", id: "gpt-5.2-codex" },
    { provider: "google", api: "google-generative-ai", id: "gemini-2.5-pro" },
    { provider: "google-vertex", api: "google-vertex", id: "gemini-2.5-pro" },
    { provider: "openrouter", api: "openai-completions", id: "anthropic/claude-sonnet-4.5" },
    { provider: "openai-compatible", api: "anthropic-messages", id: "claude-sonnet-4-5" },
    { provider: "openai-compatible", api: "openai-responses", id: "gpt-5.2" },
    { provider: "openai-compatible", api: "openai-completions", id: "custom-vllm-model" },
    { provider: "local", api: "openai-completions", id: "qwen2.5-coder:32b" },
  ] as const)(
    "does not promote DSML text into tool calls for $provider ($api / $id)",
    async ({ provider, api, id }) => {
      const model = {
        id,
        provider,
        api,
        maxTokens: 4096,
        reasoning: false,
      } as Model<Api>;
      expect(mayEmitDsmlToolCalls(model)).toBe(false);

      const stream = reliableModelStream(
        {} as Models,
        model,
        transcriptWithAskUser(),
        undefined,
        undefined,
        undefined,
        () => upstream([leakedDsml]),
      );
      const events: AssistantMessageEvent[] = [];
      for await (const event of stream) events.push(event);
      const result = await stream.result();

      expect(textDeltas(events)).toBe(leakedDsml);
      expect(result.stopReason).toBe("stop");
      expect(result.content).toEqual([{ type: "text", text: leakedDsml }]);
    },
  );

  it.each([
    { provider: "deepseek", api: "openai-completions", id: "deepseek-chat" },
    { provider: "openrouter", api: "openai-completions", id: "deepseek/deepseek-chat-v3-0324" },
    {
      provider: "fireworks",
      api: "openai-completions",
      id: "accounts/fireworks/models/DeepSeek-V3",
    },
    { provider: "amazon-bedrock", api: "bedrock-converse-stream", id: "deepseek.v3-v1:0" },
    { provider: "openai-compatible", api: "openai-completions", id: "deepseek-ai/DeepSeek-V3" },
    { provider: "local", api: "openai-completions", id: "deepseek-r1:32b" },
  ] as const)(
    "parses leaked DSML tool calls for $provider ($api / $id)",
    async ({ provider, api, id }) => {
      const model = {
        id,
        provider,
        api,
        maxTokens: 4096,
        reasoning: false,
      } as Model<Api>;
      expect(mayEmitDsmlToolCalls(model)).toBe(true);

      const stream = reliableModelStream(
        {} as Models,
        model,
        transcriptWithAskUser(),
        undefined,
        undefined,
        undefined,
        () => upstream([leakedDsml]),
      );
      const events: AssistantMessageEvent[] = [];
      for await (const event of stream) events.push(event);
      const result = await stream.result();

      expect(textDeltas(events)).toBe("");
      expect(result.stopReason).toBe("toolUse");
      expect(result.content).toEqual([
        expect.objectContaining({
          type: "toolCall",
          name: "ask_user",
          arguments: { question: "Which?" },
        }),
      ]);
    },
  );
});
