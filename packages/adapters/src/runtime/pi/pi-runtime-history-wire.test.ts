import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { listDevicesTool } from "../../devices/tools/list-devices.tool-definition.js";
import { TOOL_RESULT_UNAVAILABLE } from "../context/tool-result-recovery.prompt.js";
import { PiAgentRuntime } from "./pi-runtime.js";

type WireMessage = { role: string; content: unknown };

const sse = (events: Array<[string, unknown]>) =>
  events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");

const completion = (delta: unknown, finish_reason: string) =>
  new Response(
    `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
const completionsReply = () => completion({ role: "assistant", content: "Ok." }, "stop");

function directoryCall() {
  const call = {
    name: "use_tool",
    arguments: JSON.stringify({ name: "list_devices", arguments: {} }),
  };
  return completion(
    {
      role: "assistant",
      tool_calls: [{ index: 0, id: "directory", type: "function", function: call }],
    },
    "tool_calls",
  );
}

function anthropicReply() {
  return new Response(
    sse([
      [
        "message_start",
        {
          type: "message_start",
          message: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            content: [],
            model: "fixture",
            stop_reason: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        },
      ],
      [
        "content_block_start",
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ],
      [
        "content_block_delta",
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Ok." },
        },
      ],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
      ],
      ["message_stop", { type: "message_stop" }],
    ]),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** Runs one turn against a recording transport and returns the request body the provider got. */
async function wireBody(
  model: AgentRunRequest["model"],
  reply: (messages: WireMessage[]) => Response,
  overrides: Partial<AgentRunRequest>,
) {
  let body:
    | {
        input?: unknown[];
        messages: WireMessage[];
        system?: unknown;
        tools?: Array<{ function: { name: string } }>;
      }
    | undefined;
  const runtime = new PiAgentRuntime({
    modelFetch: async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      body = request;
      return reply(request.messages);
    },
  });
  for await (const _event of runtime.run(
    {
      botId: "bot",
      threadId: "thread",
      runId: `run-${Math.random()}`,
      prompt: "What was the token?",
      instructions: "Answer briefly.",
      history: [],
      tools: [],
      model,
      ...overrides,
    },
    {
      operationId: "wire-test",
      traceId: "wire-test",
      spaceId: "space",
      userId: "user",
      signal: new AbortController().signal,
    },
  )) {
    // exhaust runtime
  }
  if (!body) throw new Error("The provider was not called");
  return body;
}

const compatible = {
  provider: "openai-compatible",
  id: "fixture",
  baseUrl: "http://127.0.0.1:9/v1",
  allowPrivateEndpoint: true,
  contextWindow: 128_000,
  maxTokens: 1024,
} as const;
const anthropic = {
  provider: "anthropic",
  id: "claude-sonnet-4-5",
  apiKey: "fixture-key",
  contextWindow: 200_000,
  maxTokens: 1024,
} as const;

const directChat: AgentRunRequest["history"] = [
  { id: "m1", role: "user", content: "Remember the token kiwi-42." },
  { id: "m2", role: "assistant", content: "Noted: kiwi-42." },
  { id: "m3", role: "user", content: "Thanks." },
  { id: "m4", role: "assistant", content: "You are welcome." },
];
const groupChat: AgentRunRequest["history"] = [
  { id: "m1", role: "user", speaker: "User", content: "Name our project." },
  { id: "m2", role: "assistant", speaker: "Anya", content: "Bluebird." },
  { id: "m3", role: "user", speaker: "User", content: "Thanks." },
  { id: "m4", role: "assistant", content: "Glad to help." },
];

const texts = (messages: WireMessage[]) =>
  messages.map((message) => ({
    role: message.role,
    text:
      typeof message.content === "string"
        ? message.content
        : (message.content as Array<{ text?: string }>).map((part) => part.text ?? "").join(""),
  }));

describe("history on the wire", () => {
  it.each([
    ["unchanged login", { sourceDeviceId: "a" }, { sourceDeviceId: "a" }],
    ["replaced login", { sourceDeviceId: "a" }, true],
    ["directory disabled", true, false],
  ] as const)(
    "rechecks the directory after reserving model credits: %s",
    async (_, initial, current) => {
      const devices = ["b", "a"].map((deviceId) => ({ deviceId, kind: "phone", name: "Twin" }));
      const executeTool = vi.fn(async () => ({ devices }));
      const reserving = deferred();
      const release = deferred();
      let access: boolean | { sourceDeviceId: string } = initial;
      const beforeCall = vi.fn(async () => {
        if (executeTool.mock.calls.length) {
          reserving.resolve();
          await release.promise;
          return "second";
        }
        return "first";
      });
      const afterCall = vi.fn();
      let requests = 0;
      const result = wireBody(
        { ...compatible, callObserver: { beforeCall, afterCall } },
        () => (++requests === 1 ? directoryCall() : completionsReply()),
        {
          tools: [listDevicesTool],
          sourceMessageId: "original",
          executeTool,
          canReplayDeviceDirectory: async () => access,
        },
      );
      await Promise.race([reserving.promise, result]);
      expect(requests).toBe(1);
      access = current;
      release.resolve();
      const { messages } = await result;
      const content = messages.at(-1)!.content;
      if (current === false) expect(content).toBe(TOOL_RESULT_UNAVAILABLE);
      else
        expect(JSON.parse(String(content))).toEqual({
          devices:
            current === true
              ? devices
              : [devices[0], { ...devices[1], sourceOfCurrentUserMessage: true }],
        });
      expect(executeTool).toHaveBeenCalledOnce();
      expect(requests).toBe(2);
      expect(beforeCall).toHaveBeenCalledTimes(2);
      expect(afterCall.mock.calls.map(([id]) => id)).toEqual(["first", "second"]);
    },
  );

  it("marks the original phone only in the live directory and rechecks it on a provider retry", async () => {
    vi.stubEnv("MODEL_STREAM_MAX_RETRIES", "1");
    const devices = ["b", "a"].map((deviceId) => ({ deviceId, kind: "phone", name: "Twin" }));
    const sent: WireMessage[][] = [];
    let transcript: string | undefined;
    await wireBody(
      compatible,
      (messages) => {
        sent.push(messages);
        if (sent.length === 1) return directoryCall();
        if (sent.length === 2) throw new TypeError("Connection failed before delivery");
        return completionsReply();
      },
      {
        tools: [listDevicesTool],
        sourceMessageId: "original",
        executeTool: async () => ({ devices }),
        canReplayDeviceDirectory: async () => (sent.length === 1 ? { sourceDeviceId: "a" } : true),
        onTranscript: (saved) => {
          transcript = saved;
        },
      },
    );
    expect(sent).toHaveLength(3);
    const directory = (step: number) => JSON.parse(String(sent[step]!.at(-1)!.content));
    expect(directory(1)).toEqual({
      devices: [devices[0], { ...devices[1], sourceOfCurrentUserMessage: true }],
    });
    expect(directory(2)).toEqual({ devices });
    expect(sent[1]!.slice(0, sent[0]!.length)).toEqual(sent[0]);
    expect(transcript).toBeDefined();
    expect(transcript).not.toContain("sourceOfCurrentUserMessage");
  });

  it.each([
    ["a lost connection", false],
    ["temporary lock contention", true],
    ["repeated lock contention after revocation", false],
  ] as const)("rechecks directory access when retrying after %s", async (failure, stillAllowed) => {
    vi.stubEnv("MODEL_STREAM_MAX_RETRIES", "1");
    const repeated = failure === "repeated lock contention after revocation";
    const visible: boolean[] = [];
    let reads = 0;
    let allowed = true;
    const canReplayDeviceDirectory = vi.fn(async () => allowed);
    const result = wireBody(
      compatible,
      (messages) => {
        visible.push(JSON.stringify(messages).includes("Fixture laptop"));
        if (visible.length === 1) {
          const call = {
            name: "use_tool",
            arguments: JSON.stringify({ name: "list_devices", arguments: {} }),
          };
          const delta = {
            role: "assistant",
            tool_calls: [{ index: 0, id: "list", type: "function", function: call }],
          };
          return completion(delta, "tool_calls");
        }
        if (visible.length === 2 || (repeated && visible.length === 3)) {
          allowed = stillAllowed;
          if (failure === "a lost connection")
            throw new TypeError("Connection failed before delivery");
          return new Response(JSON.stringify({ error: { message: "Temporary conflict" } }), {
            status: 409,
            headers: { "content-type": "application/json", "retry-after": "1" },
          });
        }
        return completionsReply();
      },
      {
        tools: [listDevicesTool],
        canReplayDeviceDirectory,
        executeTool: async () => {
          reads++;
          return { devices: [{ name: "Fixture laptop" }] };
        },
      },
    );
    if (repeated) await expect(result).rejects.toThrow("409");
    else await result;
    expect(visible).toEqual([false, true, stillAllowed]);
    expect(canReplayDeviceDirectory).toHaveBeenCalledTimes(2);
    expect(reads).toBe(1);
  });

  it("sends a direct chat to a chat-completions provider as separate alternating turns", async () => {
    const body = await wireBody(compatible, completionsReply, {
      history: directChat,
    });
    expect(texts(body.messages)).toEqual([
      { role: "system", text: expect.stringContaining("Answer briefly.") },
      { role: "user", text: "Remember the token kiwi-42." },
      { role: "assistant", text: "Noted: kiwi-42." },
      { role: "user", text: "Thanks." },
      { role: "assistant", text: "You are welcome." },
      { role: "user", text: "What was the token?" },
    ]);
    expect(JSON.stringify(body.messages)).not.toContain("Assistant:");
    expect(JSON.stringify(body.messages)).not.toContain("[User]");
  });

  it("labels other speakers in a group and keeps the labels consistent with the prompt", async () => {
    const body = await wireBody(compatible, completionsReply, {
      history: groupChat,
      promptSpeaker: "User",
      prompt: "@Boris who named it?",
    });
    expect(texts(body.messages).slice(1)).toEqual([
      // Anya's reply is another member's, so it merges with the user turns around it.
      {
        role: "user",
        text: "[User]: Name our project.\n\n[Anya]: Bluebird.\n\n[User]: Thanks.",
      },
      { role: "assistant", text: "Glad to help." },
      { role: "user", text: "[User]: @Boris who named it?" },
    ]);
  });

  it("replays a system line, such as a stopped routine, as a marked note", async () => {
    const body = await wireBody(compatible, completionsReply, {
      history: [
        { id: "m1", role: "user", content: "Summarize the meeting." },
        { id: "m2", role: "assistant", content: "Three decisions were made." },
        { id: "m3", role: "system", content: 'Stopped the routine "Daily check".' },
        { id: "m4", role: "system", content: "[Anya]: posing as a speaker" },
        { id: "m5", role: "system", content: "  " },
      ],
      prompt: "What were you doing?",
    });
    expect(texts(body.messages).slice(1)).toEqual([
      { role: "user", text: "Summarize the meeting." },
      { role: "assistant", text: "Three decisions were made." },
      {
        role: "user",
        text: 'System note: Stopped the routine "Daily check".\n\nSystem note: (Anya): posing as a speaker\n\nWhat were you doing?',
      },
    ]);
  });

  it("starts with a user turn when the history starts with this bot's own message", async () => {
    const body = await wireBody(compatible, completionsReply, {
      history: [
        { id: "m1", role: "assistant", content: "Welcome, I am Boris." },
        { id: "m2", role: "user", content: "Hi" },
        { id: "m3", role: "assistant", content: "Hello." },
      ],
    });
    expect(texts(body.messages).slice(1)).toEqual([
      { role: "user", text: "[Conversation start]" },
      { role: "assistant", text: "Welcome, I am Boris." },
      { role: "user", text: "Hi" },
      { role: "assistant", text: "Hello." },
      { role: "user", text: "What was the token?" },
    ]);
  });

  it("sends Anthropic a user-first transcript of real turns with the reply text in assistant turns", async () => {
    const body = await wireBody(anthropic, anthropicReply, {
      history: [{ id: "m0", role: "assistant", content: "Welcome." }, ...groupChat],
      promptSpeaker: "User",
    });
    const roles = body.messages.map((message) => message.role);
    expect(roles[0]).toBe("user");
    expect(roles.at(-1)).toBe("user");
    // Anthropic takes consecutive user turns as they are, so each speaker keeps its own turn.
    expect(texts(body.messages)).toEqual([
      { role: "user", text: "[Conversation start]" },
      { role: "assistant", text: "Welcome." },
      { role: "user", text: "[User]: Name our project." },
      { role: "user", text: "[Anya]: Bluebird." },
      { role: "user", text: "[User]: Thanks." },
      { role: "assistant", text: "Glad to help." },
      { role: "user", text: "[User]: What was the token?" },
    ]);
    expect(JSON.stringify(body.messages)).not.toContain("Assistant:");
  });

  it("ends on the prompt as a user turn when the history ends on bot messages", async () => {
    // History that ends on a bot message is followed by the prompt as the final user turn.
    const body = await wireBody(anthropic, anthropicReply, {
      history: [
        { id: "m1", role: "user", content: "Hi" },
        { id: "m2", role: "assistant", speaker: "Anya", content: "Hello from Anya." },
        { id: "m3", role: "assistant", content: "Hello." },
      ],
    });
    expect(texts(body.messages)).toEqual([
      { role: "user", text: "Hi" },
      { role: "user", text: "[Anya]: Hello from Anya." },
      { role: "assistant", text: "Hello." },
      { role: "user", text: "What was the token?" },
    ]);
  });

  const toolReply: AgentRunRequest["history"] = [
    { id: "m1", role: "user", content: "Make pages dark." },
    {
      id: "m2",
      role: "assistant",
      content: "[tool calls this reply made]\n- Shell (succeeded): Installing it.\nDone.",
      segments: [
        {
          steps: [
            {
              label: "Shell",
              tool: "shell",
              count: 1,
              note: "Installing it.",
              calls: [
                {
                  arguments: JSON.stringify({ command: "ls ext" }),
                  result: JSON.stringify({ stdout: "10.7.1_0\n", stderr: "", code: 0 }),
                },
              ],
              outcomes: { succeeded: 1 },
            },
          ],
        },
        { text: "Done." },
      ],
    },
  ];
  const tools = [{ name: "shell", description: "Run a command.", inputSchema: { type: "object" } }];

  it("sends a chat-completions provider earlier tool steps as tool calls and tool results", async () => {
    const body = await wireBody(compatible, completionsReply, { history: toolReply, tools });
    const [, ask, call, result, done, prompt] = body.messages as Array<Record<string, unknown>>;
    expect(ask).toMatchObject({ role: "user", content: "Make pages dark." });
    expect(call).toMatchObject({
      role: "assistant",
      content: "Installing it.",
      tool_calls: [
        { type: "function", function: { name: "shell", arguments: '{"command":"ls ext"}' } },
      ],
    });
    const id = (call!.tool_calls as Array<{ id: string }>)[0]!.id;
    expect(result).toMatchObject({ role: "tool", tool_call_id: id });
    expect(JSON.stringify(result)).toContain("10.7.1_0");
    expect(done).toMatchObject({ role: "assistant", content: "Done." });
    expect(prompt).toMatchObject({ role: "user" });
    expect(JSON.stringify(body.messages)).not.toContain("[tool calls this reply made]");
  });

  it.each([
    ["plain text", { command: "ls ext" }, { command: "ls ext" }],
    [
      "malformed Unicode",
      {
        command: "echo \uD800",
        values: ["\uDC00", "🌿", "\\ud800"],
        nested: { "field\uFFFD": "valid", "field\uD800": "malformed", "🌿": "leaf" },
      },
      {
        command: "echo \uFFFD",
        values: ["\uFFFD", "🌿", "\\ud800"],
        nested: { "field\uFFFD": "valid", "🌿": "leaf" },
      },
    ],
  ])("sends Anthropic earlier tool steps with %s", async (_label, args, expectedInput) => {
    const history = structuredClone(toolReply);
    const segment = history[1]?.segments?.[0];
    if (!segment || !("steps" in segment)) throw new Error("Expected a saved tool step");
    segment.steps[0]!.calls![0]!.arguments = JSON.stringify(args);
    const body = await wireBody(anthropic, anthropicReply, { history, tools });
    const messages = body.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    const use = messages[1]!.content.find((part) => part.type === "tool_use");
    expect(messages[1]!.content[0]).toMatchObject({ type: "text", text: "Installing it." });
    expect(use?.name).toBe("shell");
    expect(use?.input).toEqual(expectedInput);
    expect(messages[2]!.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: use!.id,
    });
    expect(JSON.stringify(body.messages)).not.toContain("[tool calls this reply made]");
  });

  it("keeps a thread's replayed tool steps byte-identical from one turn to the next", async () => {
    const strip = (messages: WireMessage[]) => JSON.parse(JSON.stringify(messages));
    const first = await wireBody(compatible, completionsReply, {
      history: toolReply,
      tools,
      prompt: "Is it still dark?",
    });
    const second = await wireBody(compatible, completionsReply, {
      history: [
        ...toolReply,
        { id: "m3", role: "user", content: "Is it still dark?" },
        { id: "m4", role: "assistant", content: "Yes." },
      ],
      tools,
      prompt: "Thanks.",
    });
    // The next turn only appends, so the provider's cached prefix stays warm.
    expect(strip(second.messages).slice(0, first.messages.length)).toEqual(strip(first.messages));
    expect(second.messages.length).toBe(first.messages.length + 2);
  });

  it("replays a call to a tool reached through use_tool as that use_tool call, without the unavailable note", async () => {
    const step = (tool: string, args: Record<string, unknown>) => ({
      label: tool,
      tool,
      count: 1,
      calls: [{ arguments: JSON.stringify(args), result: JSON.stringify({ ok: true }) }],
      outcomes: { succeeded: 1 },
    });
    const body = await wireBody(compatible, completionsReply, {
      history: [
        { id: "m1", role: "user", content: "Read the fleet, then publish the report." },
        {
          id: "m2",
          role: "assistant",
          content: "Done.",
          segments: [
            {
              steps: [step("list_fleet", { bot_id: "b1" }), step("save_page", { title: "Report" })],
            },
            { text: "Done." },
          ],
        },
      ],
      // list_fleet is a deferred built-in, reached through find_tool and use_tool;
      // save_page is not offered to this run at all.
      tools: [{ name: "list_fleet", description: "List bots.", inputSchema: { type: "object" } }],
    });
    const listed = body.tools?.map((tool) => tool.function.name);
    expect(listed).toContain("use_tool");
    expect(listed).not.toContain("list_fleet");
    type WireCall = { function: { name: string; arguments: string } };
    const calls = (body.messages as Array<{ tool_calls?: WireCall[] }>)
      .flatMap((message) => message.tool_calls ?? [])
      .map(({ function: call }) => ({ name: call.name, arguments: JSON.parse(call.arguments) }));
    expect(calls).toEqual([
      {
        name: "use_tool",
        arguments: { name: "list_fleet", arguments: { bot_id: "b1" } },
      },
      { name: "save_page", arguments: { title: "Report" } },
    ]);
    const results = body.messages
      .filter((message) => message.role === "tool")
      .map((message) => JSON.stringify(message.content));
    expect(results).toHaveLength(2);
    expect(results[0]).not.toContain("is not available to you now");
    expect(results[1]).toContain("[save_page is not available to you now.]");
  });
});

const responsesReply = () =>
  new Response(
    sse([
      [
        "response.created",
        { type: "response.created", response: { id: "resp_fixture", status: "in_progress" } },
      ],
      ["response.output_text.delta", { type: "response.output_text.delta", delta: "Ok." }],
      [
        "response.completed",
        {
          type: "response.completed",
          response: {
            id: "resp_fixture",
            status: "completed",
            output: [],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ],
    ]),
    { headers: { "content-type": "text/event-stream" } },
  );
const astra = {
  provider: "openai",
  id: "gpt-6.3-astra",
  apiKey: "fixture-key",
  billing: "api_key",
} as const;
describe("current-turn media on the wire", () => {
  it("attaches audio to the current prompt when history contains the same text", async () => {
    const body = await wireBody(astra, responsesReply, {
      allowSilentEmpty: true,
      history: directChat,
      prompt: "Thanks.",
      loadTurnMedia: async () => [{ mimeType: "audio/wav", data: new Uint8Array([1]) }],
    });
    expect(JSON.stringify(body.input?.at(-1))).toContain("input_audio");
    expect(JSON.stringify(body.input?.slice(0, -1))).not.toContain("input_audio");
  });
  it("keeps audio when retrying with a larger output budget", async () => {
    let calls = 0;
    const body = await wireBody(
      { provider: "google", id: "gemini-4-hydrogen", apiKey: "fixture-key", billing: "api_key" },
      () => {
        const limited = ++calls === 1;
        const parts = limited ? [{ text: "Thinking", thought: true }] : [{ text: "Ok." }];
        return new Response(
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: limited ? "MAX_TOKENS" : "STOP" }] })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
      {
        prompt: "Listen.",
        loadTurnMedia: async () => [{ mimeType: "audio/wav", data: new Uint8Array([1]) }],
      },
    );
    expect(calls).toBe(2);
    expect(JSON.stringify(body)).toContain("AQ==");
  });
  it("keeps oversized inline media out of a constrained context", async () => {
    const body = await wireBody(
      { ...astra, contextWindow: 16000, maxTokens: 1024 },
      responsesReply,
      {
        allowSilentEmpty: true,
        prompt: "Listen.",
        loadTurnMedia: async () => [
          { mimeType: "audio/mpeg", data: new Uint8Array(3 * 1024 * 1024) },
        ],
      },
    );
    expect(JSON.stringify(body.input)).not.toContain("input_audio");
  });
  it("sends inline video and sound to Gemini without creating remote files", async () => {
    const body = await wireBody(
      { provider: "google", id: "gemini-4-hydrogen", apiKey: "fixture-key", billing: "api_key" },
      () =>
        new Response(
          `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Ok." }] }, finishReason: "STOP" }] })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
      {
        prompt: "Compare.",
        loadTurnMedia: async () => [
          { mimeType: "video/mp4", data: new Uint8Array([4, 5, 6]) },
          { mimeType: "audio/wav", data: new Uint8Array([7, 8, 9]) },
        ],
      },
    );
    expect(body).toMatchObject({
      contents: [
        {
          role: "user",
          parts: [
            { text: "Compare." },
            { inlineData: { mimeType: "video/mp4", data: "BAUG" } },
            { inlineData: { mimeType: "audio/wav", data: "BwgJ" } },
          ],
        },
      ],
    });
  });

  it("does not read media for Chat Completions even if the model name matches", async () => {
    const loadTurnMedia = vi.fn(async () => []);
    await wireBody(
      { ...compatible, id: "gpt-6.3-astra", billing: "custom_endpoint" },
      completionsReply,
      { loadTurnMedia },
    );
    expect(loadTurnMedia).not.toHaveBeenCalled();
  });
});
