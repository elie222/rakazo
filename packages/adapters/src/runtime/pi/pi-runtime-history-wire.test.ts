import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import * as localMedia from "../../models/endpoints/local-video.js";
import { computerTools } from "../../tools/builtin-computer.tool-definition.js";
import { PiAgentRuntime } from "./pi-runtime.js";

type WireMessage = { role: string; content: unknown };

const sse = (events: Array<[string, unknown]>) =>
  events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");

const completionsReply = () =>
  new Response(
    `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: "Ok." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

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
  reply: () => Response,
  overrides: Partial<AgentRunRequest>,
  files?: (url: URL, init?: RequestInit) => Response,
) {
  let body:
    | {
        messages: WireMessage[];
        input?: WireMessage[];
        system?: unknown;
        tools?: Array<{ function: { name: string } }>;
      }
    | undefined;
  const runtime = new PiAgentRuntime({
    modelFetch: async (_input, init) => {
      const url = new URL(_input instanceof Request ? _input.url : String(_input));
      if (files && url.pathname.includes("/files")) return files(url, init);
      body = JSON.parse(String(init?.body));
      return reply();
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
  ...compatible,
  id: "gpt-6.3-astra",
  apiProtocol: "responses",
  billing: "custom_endpoint",
} as const;

describe("current-turn media on the wire", () => {
  it("hosts a requested MP4 on the same Responses endpoint and deletes it after the turn", async () => {
    const calls: string[] = [];
    const body = await wireBody(
      astra,
      responsesReply,
      {
        allowHostedVideo: true,
        allowSilentEmpty: true,
        prompt: "/upload-video Watch.",
        loadTurnMedia: async () => [{ mimeType: "video/mp4", data: new Uint8Array([4, 5]) }],
      },
      (url, init) => {
        calls.push(`${init?.method} ${url.pathname}`);
        if (init?.method === "DELETE") return Response.json({ deleted: true });
        const form = init?.body as FormData;
        const file = form.get("file") as File;
        calls.push(
          `${file.type} ${file.size} ${form.get("purpose")} ${form.get("expires_after[seconds]")}`,
        );
        return Response.json({ id: "file-clip", filename: file.name, purpose: "user_data" });
      },
    );
    expect(calls).toEqual([
      "POST /v1/files",
      "video/mp4 2 user_data 3600",
      "DELETE /v1/files/file-clip",
    ]);
    expect(body.tools).toContainEqual({ type: "video_read", execution: "server" });
    expect(body.input?.at(-1)?.content).toContainEqual({
      type: "input_video_reference",
      execution: "server",
      file_id: "file-clip",
    });
  });

  it("cleans up a valid file receipt even if the echoed metadata is wrong", async () => {
    const calls: string[] = [];
    const body = await wireBody(
      astra,
      responsesReply,
      {
        allowHostedVideo: true,
        allowSilentEmpty: true,
        prompt: "/upload-video Watch.",
        loadTurnMedia: async () => [{ mimeType: "video/mp4", data: new Uint8Array([1]) }],
      },
      (url, init) => {
        calls.push(`${init?.method} ${url.pathname}`);
        return Response.json({
          id: "file-created",
          filename: "normalized.mp4",
          purpose: "user_data",
        });
      },
    );
    expect(calls).toEqual(["POST /v1/files", "DELETE /v1/files/file-created"]);
    expect(JSON.stringify(body)).not.toContain("file-created");
  });
  it("does not upload a video before checking the accompanying audio budget", async () => {
    const files = vi.fn(() => new Response(null, { status: 400 }));
    await wireBody(
      { ...astra, contextWindow: 16000 },
      responsesReply,
      {
        allowHostedVideo: true,
        allowSilentEmpty: true,
        prompt: "/upload-video Watch.",
        loadTurnMedia: async () => [
          { mimeType: "video/mp4", data: new Uint8Array([4]) },
          { mimeType: "audio/wav", data: new Uint8Array(1024 * 1024) },
        ],
      },
      files,
    );
    expect(files).not.toHaveBeenCalled();
  });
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
  it("keeps oversized inline media out of a constrained context", async () => {
    const body = await wireBody({ ...astra, contextWindow: 16000 }, responsesReply, {
      allowSilentEmpty: true,
      prompt: "Listen.",
      loadTurnMedia: async () => [{ mimeType: "audio/mpeg", data: new Uint8Array(1024 * 1024) }],
    });
    expect(JSON.stringify(body.input)).not.toContain("input_audio");
  });
  it.each(["unsupported", "malformed", "disconnected"])(
    "keeps audio without a dangling video when Files is %s",
    async (failure) => {
      const files = vi.fn((_url: URL, init?: RequestInit) => {
        if (failure === "disconnected") throw new TypeError("connection closed");
        if (failure === "unsupported") return new Response(null, { status: 404 });
        const form = init?.body as FormData;
        const file = form.get("file") as File;
        return Response.json({
          id: "file-clip/../unrelated",
          filename: file.name,
          purpose: "user_data",
        });
      });
      const body = await wireBody(
        astra,
        responsesReply,
        {
          allowHostedVideo: true,
          allowSilentEmpty: true,
          loadTurnMedia: async () => [
            { mimeType: "video/mp4", data: new Uint8Array([1]) },
            { mimeType: "audio/wav", data: new Uint8Array([2]) },
          ],
        },
        files,
      );
      expect(files).toHaveBeenCalledTimes(1);
      expect(body.input?.at(-1)?.content).toEqual([
        expect.objectContaining({ type: "input_text" }),
        expect.objectContaining({ type: "input_audio" }),
      ]);
      expect(JSON.stringify(body)).not.toContain("video_read");
    },
  );

  it.each([
    [false, false],
    [true, true],
  ])(
    "offers local MP4 without hosting with opt-in %s and zero retention %s",
    async (allowHostedVideo, zeroDataRetention) => {
      const loadTurnMedia = vi.fn(async () => []);
      await wireBody({ ...astra, zeroDataRetention }, responsesReply, {
        allowHostedVideo,
        loadTurnMedia,
        allowSilentEmpty: true,
      });
      expect(loadTurnMedia).toHaveBeenCalledWith([
        "audio/mpeg",
        "audio/wav",
        "video/mp4",
        "video/quicktime",
        "video/3gpp",
      ]);
    },
  );

  it("sends audio with the current prompt on a compatible Responses connection", async () => {
    const loadTurnMedia = vi.fn(async () => [
      { mimeType: "audio/mpeg", data: new Uint8Array([1, 2, 3]) },
    ]);
    const body = await wireBody(astra, responsesReply, {
      history: directChat,
      prompt: "Listen.",
      loadTurnMedia,
      allowSilentEmpty: true,
    });
    const input = body.input ?? [];
    expect(input.at(-1)).toMatchObject({
      role: "user",
      content: [
        { type: "input_text", text: "Listen." },
        { type: "input_audio", audio_url: "data:audio/mpeg;base64,AQID" },
      ],
    });
    expect(JSON.stringify(input.slice(0, -1))).not.toContain("input_audio");
    expect(loadTurnMedia).toHaveBeenCalledTimes(1);
  });

  it("sends inline video and sound to Gemini without creating remote files", async () => {
    const body = await wireBody(
      { provider: "google", id: "gemini-2.5-flash", apiKey: "fixture-key", billing: "api_key" },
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

function finalMediaReply() {
  const item = {
    type: "message",
    role: "assistant",
    id: "msg_fixture",
    status: "completed",
    content: [{ type: "output_text", text: "Done.", annotations: [] }],
  };
  const events = [
    { type: "response.created", response: { id: "resp_2", status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, content: [], status: "in_progress" },
    },
    {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Done." },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_2",
        status: "completed",
        output: [item],
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      },
    },
  ];
  return new Response(sse(events.map((event) => [event.type, event])), {
    headers: { "content-type": "text/event-stream" },
  });
}
function readMediaReply(args: Record<string, unknown>) {
  const item = {
    type: "function_call",
    id: "fc_fixture",
    call_id: "call_clip",
    name: "read_file",
    arguments: JSON.stringify(args),
    status: "completed",
  };
  const events = [
    { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, arguments: "", status: "in_progress" },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
  return new Response(sse(events.map((event) => [event.type, event])), {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("on-demand file reads on the Responses wire", () => {
  const tools = computerTools.filter((tool) => tool.name === "read_file");
  it("delivers successive intervals when the endpoint reuses both Responses IDs", async () => {
    const read = vi.fn(async (call: Record<string, unknown>) => ({
      audio: {
        start_seconds: Number(call.start_seconds),
        audio_url: `data:audio/wav;base64,${call.start_seconds ? "AQ==" : "AA=="}`,
      },
    }));
    vi.spyOn(localMedia, "openLocalMedia").mockResolvedValue({
      metadata: { duration_seconds: 2, has_audio: true, width: 0, height: 0, source_fps: 0 },
      read,
    });
    let round = 0;
    const body = await wireBody(
      astra,
      () => {
        const start = round++;
        return start < 2
          ? readMediaReply({ path: "test.wav", start_seconds: start, end_seconds: start + 1 })
          : finalMediaReply();
      },
      {
        tools,
        allowFileMedia: true,
        allowSilentEmpty: true,
        executeTool: async (_name, _params, _id, _route, observer) =>
          observer?.readMedia?.(Buffer.from("fixture"), "audio/wav"),
      },
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(body.input).match(/data:audio\/wav;base64,[A-Za-z=]+/g)).toEqual([
      "data:audio/wav;base64,AA==",
      "data:audio/wav;base64,AQ==",
    ]);
  });
  it("restores the ordinary read_file schema on the first backup request", async () => {
    let round = 0;
    const body = await wireBody(
      astra,
      () =>
        round++
          ? finalMediaReply()
          : Response.json({ error: { message: "Service unavailable" } }, { status: 503 }),
      {
        tools,
        allowFileMedia: true,
        allowSilentEmpty: true,
        fallbackModels: [{ ...astra, id: "backup" }],
      },
    );
    expect(body).toMatchObject({ model: "backup" });
    expect(JSON.stringify(body.tools)).toContain("read_file");
    expect(JSON.stringify(body.tools)).not.toContain("media_mode");
  });
  it.each([{ path: "sound.wav" }, { attachmentId: "fixture" }])(
    "sends the clip, not a transcript, on the same text-only turn: %j",
    async (source) => {
      const args = { ...source, start_seconds: 1, end_seconds: 2, media_mode: "audio" };
      const audio_url = "data:audio/wav;base64,UkZGRg==";
      const read = vi.fn(async () => ({ audio: { start_seconds: 1, audio_url } }));
      vi.spyOn(localMedia, "openLocalMedia").mockResolvedValue({
        metadata: { duration_seconds: 3, has_audio: true, width: 0, height: 0, source_fps: 0 },
        read,
      });
      const persisted: unknown[] = [];
      let rounds = 0;
      const body = await wireBody(
        astra,
        () => (rounds++ ? finalMediaReply() : readMediaReply(args)),
        {
          tools,
          allowFileMedia: true,
          allowSilentEmpty: true,
          executeTool: async (_name, params, _id, _route, observer) => {
            persisted.push(params);
            return observer?.readMedia?.(Buffer.from("fixture"), "audio/wav");
          },
          onTranscript: (text) => {
            persisted.push(text);
          },
          onToolCompleted: (result) => {
            persisted.push(result);
          },
        },
      );
      expect(rounds).toBe(2);
      expect(persisted).toContainEqual(expect.objectContaining(args));
      expect(JSON.stringify(persisted)).not.toContain("base64,");
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({ start_seconds: 1, end_seconds: 2, modalities: ["audio"] }),
        expect.anything(),
      );
      expect(body.input).toContainEqual(
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call_clip",
          output: [
            expect.objectContaining({ type: "input_text" }),
            { type: "input_audio", audio_url },
          ],
        }),
      );
    },
  );
  it("keeps normal schemas for ineligible runs or endpoints", async () => {
    for (const [model, allowFileMedia] of [
      [astra, false],
      [{ ...astra, id: "gpt-5.4" }, true],
    ] as const) {
      const body = await wireBody(model, responsesReply, {
        tools,
        allowFileMedia,
        allowSilentEmpty: true,
      });
      expect(JSON.stringify(body.tools)).not.toContain("media_mode");
    }
  });
});
