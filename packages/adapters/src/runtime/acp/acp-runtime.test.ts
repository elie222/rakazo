import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
  ConnectorTool,
} from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalPausedToolResult } from "../../approvals/approval-effect.js";
import { buildApprovalContinuation } from "../../runs/lifecycle/run-effects.js";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import { acpAgentRuntime } from "./acp-runtime.js";

const FAKE_AGENT = fileURLToPath(new URL("./fake-acp-agent.test-support.mjs", import.meta.url));

const TOOLS: ConnectorTool[] = [
  {
    name: "get_weather",
    description: "Get the weather for a city.",
    inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    readOnly: true,
  },
  {
    name: "send_note",
    description: "Send a note.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
];

type Recorded = { type: string; [key: string]: unknown };

let dir: string;
let recordFile: string;

function descriptor(overrides: Partial<AcpAgentDescriptor> = {}): AcpAgentDescriptor {
  return {
    id: "fake-agent",
    label: "Fake agent",
    command: process.execPath,
    notInstalled: "Fake agent is not installed.",
    async launch({ files, instructions, toolServer, env }) {
      return { args: [FAKE_AGENT, recordFile, files, instructions, toolServer], env };
    },
    toolCallName: (server, tool) => `${server}_${tool}`,
    ...overrides,
  };
}

const fallback: AgentRuntime = {
  describe: () => ({ id: "fallback" }) as never,
  abort: vi.fn(async () => {}),
  async *run() {
    yield { type: "text", text: "from the fallback" };
    yield { type: "done" };
  },
};

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    botId: "bot-1",
    threadId: `thread-${randomUUID()}`,
    runId: randomUUID(),
    prompt: "hello",
    instructions: "You are Pip.",
    history: [],
    tools: TOOLS,
    usageOperationKind: "answer",
    model: { provider: "fake-agent", id: "fake/large" },
    executeTool: vi.fn(async (name: string) =>
      name === "send_note" ? approvalPausedToolResult() : { forecast: "sunny" },
    ),
    ...overrides,
  };
}

async function collect(runtime: AgentRuntime, input: AgentRunRequest) {
  const events: AgentRuntimeEvent[] = [];
  try {
    for await (const event of runtime.run(input, {})) events.push(event);
    return { events, text: textOf(events) };
  } catch (error) {
    return { events, text: textOf(events), error: error as Error };
  }
}

function textOf(events: AgentRuntimeEvent[]) {
  return events.map((event) => (event.type === "text" ? event.text : "")).join("");
}

function recorded(): Recorded[] {
  if (!existsSync(recordFile)) return [];
  return readFileSync(recordFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Recorded);
}

function requests(method: string) {
  return recorded().filter((event) => event.type === "request" && event.method === method);
}

function promptText(index = -1) {
  const prompt = requests("session/prompt").at(index)?.params as {
    prompt: Array<{ text?: string }>;
  };
  return prompt.prompt.map((block) => block.text ?? "").join("\n");
}

const allowed = async () => undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rakazo-acp-test-"));
  recordFile = join(dir, "record.jsonl");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("acpAgentRuntime", () => {
  it("runs a Rakazo tool the agent calls and streams its reply", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const input = request({ prompt: "What is the weather?" });

    const { events, text, error } = await collect(runtime, input);

    expect(error).toBeUndefined();
    expect(text).toBe('Checking. It is {"forecast":"sunny"}.');
    expect(input.executeTool).toHaveBeenCalledWith(
      "get_weather",
      { city: "Paris" },
      expect.any(String),
      undefined,
      expect.anything(),
    );
    expect(events.map((event) => event.type)).toEqual([
      "thinking",
      "text",
      "tool",
      "turn",
      "text",
      "usage",
      "done",
    ]);
    expect(events.find((event) => event.type === "usage")).toMatchObject({
      provider: "fake-agent",
      inputTokens: 120,
      outputTokens: 8,
      costUsd: null,
    });
    expect(recorded().find((event) => event.type === "tools")?.names).toEqual([
      "get_weather",
      "send_note",
    ]);
    // The tool endpoint answers only with this turn's token.
    expect(recorded().find((event) => event.type === "unauthenticated")?.status).toBe(401);
  });

  it("gives the agent Rakazo's instructions and only the allowlisted environment", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "sk-fake-openrouter-key");
    vi.stubEnv("DATABASE_URL", "postgres://user:fake-password@db.example.invalid/rakazo");
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    await collect(runtime, request());

    const start = recorded().find((event) => event.type === "start") as unknown as {
      argv: string[];
      env: Record<string, string>;
    };
    expect(start.argv.slice(1)).toEqual(["You are Pip.", "rakazo"]);
    expect(start.env.PATH).toBe(process.env.PATH);
    expect(start.env.OPENROUTER_API_KEY).toBeUndefined();
    expect(start.env.DATABASE_URL).toBeUndefined();
  });

  it("offers the agent no files or terminal of its own", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    await collect(runtime, request());

    expect(requests("initialize")[0]?.params).toMatchObject({
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
  });

  it("selects the deployment model when the agent offers a model choice", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    await collect(runtime, request());

    expect(requests("session/set_config_option")[0]?.params).toMatchObject({
      configId: "model",
      value: "fake/large",
    });
  });

  it("refuses a model the agent does not offer", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    const { error } = await collect(
      runtime,
      request({ model: { provider: "fake-agent", id: "fake/missing" } }),
    );

    expect(error?.message).toContain('no model "fake/missing"');
    expect(requests("session/prompt")).toHaveLength(0);
  });

  it("starts a new session with the chat so far, and continues it with only what is new", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    const history: AgentRunRequest["history"] = [
      { id: "m1", role: "user", content: "Earlier question" },
      { id: "m2", role: "assistant", content: "Earlier answer" },
    ];

    await collect(runtime, request({ threadId, history, sourceMessageId: "m3" }));
    const first = promptText();
    await collect(
      runtime,
      request({
        threadId,
        sourceMessageId: "m6",
        history: [
          ...history,
          { id: "m3", role: "user", content: "hello" },
          { id: "m4", role: "assistant", content: "ok" },
          { id: "m5", role: "user", content: "A teammate's aside", speaker: "Sam" },
        ],
        prompt: "next",
      }),
    );

    expect(first).toContain("[User]: Earlier question");
    expect(first).toContain("[You]: Earlier answer");
    expect(requests("session/new")).toHaveLength(1);
    expect(requests("session/resume")).toHaveLength(1);
    const second = promptText();
    expect(second).toContain("[Sam]: A teammate's aside");
    expect(second).not.toContain("Earlier question");
    expect(second).not.toContain("[User]: hello");
    expect(second.endsWith("next")).toBe(true);
  });

  it("tells the agent when a tool returned an error", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    await collect(
      runtime,
      request({ prompt: "weather", executeTool: vi.fn(async () => ({ error: "No such city" })) }),
    );

    expect(recorded().find((event) => event.type === "tool_result")?.result).toMatchObject({
      isError: true,
    });
  });

  it("gives a second turn running in the same chat a session of its own", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;

    await Promise.all([
      collect(runtime, request({ threadId, prompt: "weather" })),
      collect(runtime, request({ threadId, prompt: "hello" })),
    ]);

    expect(requests("session/new")).toHaveLength(2);
    expect(requests("session/delete")).toHaveLength(1);
    // The chat's own session then learns what the bot replied in the other one.
    await collect(
      runtime,
      request({
        threadId,
        prompt: "next",
        history: [{ id: "m9", role: "assistant", content: "Reply from the other turn" }],
      }),
    );
    expect(promptText()).toContain("[You]: Reply from the other turn");
  });

  it("keeps the newest message when it alone is longer than a new session's history", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const long = `start ${"x".repeat(40_000)} end`;

    await collect(runtime, request({ history: [{ id: "m1", role: "user", content: long }] }));

    expect(promptText()).toContain("x end");
  });

  it("starts over from the chat when the agent no longer has the session", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    const history: AgentRunRequest["history"] = [
      { id: "m1", role: "user", content: "Earlier question" },
    ];
    await collect(runtime, request({ threadId, history }));
    rmSync(`${recordFile}.sessions`);

    const { error } = await collect(runtime, request({ threadId, history, prompt: "again" }));

    expect(error).toBeUndefined();
    expect(requests("session/new")).toHaveLength(2);
    expect(promptText()).toContain("[User]: Earlier question");
  });

  it("runs an approved call once on the continuation, with its original arguments", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    const executeTool = vi
      .fn()
      .mockResolvedValueOnce(approvalPausedToolResult())
      .mockResolvedValueOnce({ sent: true });

    const paused = await collect(
      runtime,
      request({ threadId, prompt: "Send a note", executeTool }),
    );
    const pausedArgs = executeTool.mock.calls[0]?.[1];
    // The prompt Rakazo builds for a run resumed after the person approved the request.
    const continuation = buildApprovalContinuation(
      [{ kind: "send_note", request: pausedArgs }],
      (args) => JSON.stringify(args),
    )!;
    const resumed = await collect(
      runtime,
      request({ threadId, prompt: continuation, executeTool }),
    );

    expect(paused.events.at(-1)?.type).toBe("done");
    expect(
      recorded().some(
        (event) => event.type === "notification" && event.method === "session/cancel",
      ),
    ).toBe(true);
    expect(requests("session/resume")).toHaveLength(1);
    expect(executeTool).toHaveBeenCalledTimes(2);
    expect(executeTool.mock.calls[1]?.[0]).toBe("send_note");
    expect(executeTool.mock.calls[1]?.[1]).toEqual(pausedArgs);
    expect(resumed.error).toBeUndefined();
    expect(resumed.text).toBe('Done: {"sent":true}');
  });

  it("stops a turn in which the agent uses a tool of its own", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;

    const { error } = await collect(runtime, request({ threadId, prompt: "go native" }));
    await collect(runtime, request({ threadId, prompt: "after" }));

    expect(error?.message).toContain("tried to use its own tools (bash)");
    // The session that ran its own tool is not continued.
    expect(requests("session/resume")).toHaveLength(0);
  });

  it("refuses the agent's permission requests and stops the turn", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    const { error } = await collect(runtime, request({ prompt: "ask permission" }));

    expect(error?.message).toContain("tried to use its own tools (bash)");
  });

  it("runs a helper request in its own session and deletes it", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    await collect(runtime, request({ threadId }));

    const { text } = await collect(
      runtime,
      request({ threadId, tools: [], usageOperationKind: "setup", prompt: "a title" }),
    );

    expect(text).toBe("ok");
    expect(requests("session/new")).toHaveLength(2);
    expect(requests("session/new")[1]?.params).toMatchObject({ mcpServers: [] });
    expect(requests("session/delete")).toHaveLength(1);
  });

  it("removes a failed helper's session and keeps the chat's", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    await collect(runtime, request({ threadId }));

    const { error } = await collect(
      runtime,
      request({ threadId, tools: [], usageOperationKind: "setup", prompt: "fail" }),
    );
    await collect(runtime, request({ threadId, prompt: "next" }));

    expect(error).toBeDefined();
    expect(requests("session/delete")).toHaveLength(1);
    expect(requests("session/resume")).toHaveLength(1);
  });

  it("moves a turn the agent failed to the person's backup model", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const onModelChange = vi.fn(async () => {});

    const { text, error } = await collect(
      runtime,
      request({
        prompt: "fail",
        fallbackModels: [{ provider: "openrouter", id: "some/backup" }],
        resolveFallbackModel: async (provider, id) => ({ provider, id }),
        onModelChange,
      }),
    );

    expect(error).toBeUndefined();
    expect(text).toBe("from the fallback");
    expect(onModelChange).toHaveBeenCalledWith("openrouter", "some/backup");
  });

  it("answers with the run's fallback text when the agent ends without a reply", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    const { text } = await collect(
      runtime,
      request({ prompt: "stay silent", emptyResponseText: "Nothing to add." }),
    );

    expect(text).toBe("Nothing to add.");
  });

  it("gives a helper its answer in the done event", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    const { events } = await collect(
      runtime,
      request({ tools: [], usageOperationKind: "setup", prompt: "check" }),
    );

    expect(events.at(-1)).toEqual({ type: "done", text: "ok" });
  });

  it("reports the agent's error answer", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    const { error } = await collect(runtime, request({ prompt: "fail" }));

    expect(error?.message).toBe("Fake agent error: Model is overloaded");
  });

  it("sends the descriptor's session settings with every session request", async () => {
    const runtime = acpAgentRuntime(
      fallback,
      descriptor({
        sessionMeta: ({ instructions, toolServer }) => ({ fake: { instructions, toolServer } }),
      }),
      { accessCheck: allowed },
    );
    const threadId = `thread-${randomUUID()}`;

    await collect(runtime, request({ threadId }));
    await collect(runtime, request({ threadId, prompt: "again" }));

    const meta = { fake: { instructions: "You are Pip.", toolServer: "rakazo" } };
    expect(requests("session/new")[0]?.params).toMatchObject({ _meta: meta });
    expect(requests("session/resume")[0]?.params).toMatchObject({ _meta: meta });
  });

  it("says how to sign the agent in when it is signed out", async () => {
    const runtime = acpAgentRuntime(
      fallback,
      descriptor({
        signIn: "Sign in with fake login.",
        sessionMeta: () => ({ fake: { signedOut: true } }),
      }),
      { accessCheck: allowed },
    );

    const { error } = await collect(runtime, request());

    expect(error?.message).toBe(
      "Fake agent API error (401): Fake agent on this server is not signed in. Sign in with fake login.",
    );
  });

  it("refuses to run when the personal CLI gate refuses", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), {
      accessCheck: async () => "Only one account.",
    });

    const { error } = await collect(runtime, request());

    expect(error?.message).toBe("Only one account.");
    expect(recorded()).toHaveLength(0);
  });

  it("says when the agent CLI is not installed", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor({ command: "rakazo-no-such-agent-cli" }), {
      accessCheck: allowed,
    });

    const { error } = await collect(runtime, request());

    expect(error?.message).toBe("Fake agent is not installed.");
  });

  describe("on a CLI that passes images on", () => {
    const SCREEN_TOOLS: ConnectorTool[] = [
      {
        name: "computer_observe",
        description: "Take a screenshot.",
        inputSchema: { type: "object", properties: {} },
        readOnly: true,
      },
      {
        name: "enter_computer_mode",
        description: "Switch to the computer model.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "request_takeover",
        description: "Ask the person to take over the screen.",
        inputSchema: { type: "object", properties: { reason: { type: "string" } } },
      },
    ];
    const screenshot = {
      kind: "agent_tool_result",
      content: [
        { type: "text", text: "The screen." },
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
      ],
    };

    it("offers the screen tools and returns screenshots as images", async () => {
      const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
        accessCheck: allowed,
      });

      await collect(
        runtime,
        request({
          prompt: "weather",
          tools: [...TOOLS, ...SCREEN_TOOLS],
          executeTool: vi.fn(async () => screenshot),
        }),
      );

      // One model, so there is no computer mode to switch into.
      expect(recorded().find((event) => event.type === "tools")?.names).toEqual([
        "computer_observe",
        "get_weather",
        "request_takeover",
        "send_note",
      ]);
      expect(recorded().find((event) => event.type === "tool_result")?.result).toMatchObject({
        content: [
          { type: "text", text: "The screen." },
          { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
        ],
      });
    });

    it("pauses for a takeover and continues the same session afterwards", async () => {
      const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
        accessCheck: allowed,
      });
      const threadId = `thread-${randomUUID()}`;
      const tools = [...TOOLS, ...SCREEN_TOOLS];

      const paused = await collect(runtime, request({ threadId, prompt: "takeover", tools }));
      await collect(
        runtime,
        request({ threadId, prompt: "The user finished on the computer.", tools }),
      );

      expect(paused.events).toContainEqual(
        expect.objectContaining({ type: "takeover", reason: "Log in for me" }),
      );
      expect(paused.events.at(-1)?.type).toBe("done");
      expect(
        recorded().some(
          (event) => event.type === "notification" && event.method === "session/cancel",
        ),
      ).toBe(true);
      expect(requests("session/resume")).toHaveLength(1);
    });

    it("sends the images people attach with their message", async () => {
      const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
        accessCheck: allowed,
      });

      await collect(
        runtime,
        request({
          currentTurnImages: [
            { name: "photo.png", mimeType: "image/png", data: new Uint8Array([1, 2, 3]) },
          ],
        }),
      );

      const prompt = requests("session/prompt")[0]?.params as { prompt: unknown[] };
      expect(prompt.prompt).toContainEqual({ type: "image", mimeType: "image/png", data: "AQID" });
    });

    it("puts each image after its message and names which message each came from", async () => {
      const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
        accessCheck: allowed,
      });
      const old = { name: "old.png", mimeType: "image/png" as const, data: new Uint8Array([1]) };
      const fresh = { name: "new.png", mimeType: "image/png" as const, data: new Uint8Array([2]) };

      await collect(
        runtime,
        request({
          prompt: "What is in my new photo?",
          history: [{ id: "m1", role: "user", content: "An old photo", images: [old] }],
          currentTurnImages: [fresh],
        }),
      );

      const prompt = requests("session/prompt")[0]?.params as {
        prompt: Array<{ type: string; text?: string; data?: string }>;
      };
      expect(prompt.prompt.map((block) => block.data ?? block.type)).toEqual([
        "text",
        "AQ==",
        "text",
        "Ag==",
        "text",
      ]);
      expect(prompt.prompt[0]?.text).toContain("[User]: An old photo");
      expect(prompt.prompt[2]?.text).toContain("What is in my new photo?");
      expect(prompt.prompt[4]?.text).toContain("1. From [User]: An old photo");
      expect(prompt.prompt[4]?.text).toContain("2. Attached to this message");
    });

    it("does not send a message's images again once it is in the history", async () => {
      const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
        accessCheck: allowed,
      });
      const threadId = `thread-${randomUUID()}`;
      const images = [{ name: "p.png", mimeType: "image/png" as const, data: new Uint8Array([1]) }];

      await collect(
        runtime,
        request({ threadId, sourceMessageId: "m1", prompt: "Look", currentTurnImages: images }),
      );
      await collect(
        runtime,
        request({
          threadId,
          prompt: "next",
          history: [{ id: "m1", role: "user", content: "Look", images }],
        }),
      );

      const prompt = requests("session/prompt")[1]?.params as { prompt: Array<{ type: string }> };
      expect(prompt.prompt.map((block) => block.type)).toEqual(["text"]);
    });

    it("does not send the bot's own screenshots back to it", async () => {
      const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
        accessCheck: allowed,
      });
      const threadId = `thread-${randomUUID()}`;
      const screenshot = {
        name: "s.png",
        mimeType: "image/png" as const,
        data: new Uint8Array([9]),
      };

      await collect(runtime, request({ threadId, sourceMessageId: "m1" }));
      const history: AgentRunRequest["history"] = [
        { id: "m1", role: "user", content: "hello" },
        { id: "m2", role: "assistant", content: "ok", images: [screenshot] },
      ];
      await collect(runtime, request({ threadId, prompt: "next", history }));
      await collect(runtime, request({ threadId, prompt: "again", history }));

      for (const index of [1, 2]) {
        const prompt = requests("session/prompt")[index]?.params as {
          prompt: Array<{ type: string }>;
        };
        expect(prompt.prompt.map((block) => block.type)).toEqual(["text"]);
      }
    });

    it("sends the same photo attached twice as two images", async () => {
      const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
        accessCheck: allowed,
      });
      const photo = { name: "p.png", mimeType: "image/png" as const, data: new Uint8Array([3]) };

      await collect(runtime, request({ sourceMessageId: "m1", currentTurnImages: [photo, photo] }));

      const prompt = requests("session/prompt")[0]?.params as { prompt: Array<{ type: string }> };
      expect(prompt.prompt.filter((block) => block.type === "image")).toHaveLength(2);
    });

    it("does not resend a message's photos when a paused run resumes", async () => {
      const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
        accessCheck: allowed,
      });
      const threadId = `thread-${randomUUID()}`;
      const photo = { name: "p.png", mimeType: "image/png" as const, data: new Uint8Array([7]) };
      const run = { threadId, sourceMessageId: "m1", currentTurnImages: [photo] };

      await collect(runtime, request({ ...run, prompt: "Look" }));
      await collect(runtime, request({ ...run, prompt: "Look, the person approved" }));

      const prompt = requests("session/prompt")[1]?.params as { prompt: Array<{ type: string }> };
      expect(prompt.prompt.map((block) => block.type)).toEqual(["text"]);
    });

    it("sends a message's other images once they can be read, whatever their order", async () => {
      const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
        accessCheck: allowed,
      });
      const threadId = `thread-${randomUUID()}`;
      const first = { name: "a.png", mimeType: "image/png" as const, data: new Uint8Array([1]) };
      const second = { name: "b.png", mimeType: "image/png" as const, data: new Uint8Array([2]) };
      const message = { id: "m1", role: "user" as const, content: "Two photos" };

      // Only the second photo could be read on the first turn.
      await collect(runtime, request({ threadId, history: [{ ...message, images: [second] }] }));
      await collect(
        runtime,
        request({ threadId, prompt: "next", history: [{ ...message, images: [first, second] }] }),
      );

      const prompt = requests("session/prompt")[1]?.params as {
        prompt: Array<{ type: string; data?: string }>;
      };
      expect(
        prompt.prompt.filter((block) => block.type === "image").map((block) => block.data),
      ).toEqual(["AQ=="]);
    });

    it("sends an earlier message's image once it can be read", async () => {
      const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
        accessCheck: allowed,
      });
      const threadId = `thread-${randomUUID()}`;
      const message = { id: "m1", role: "user" as const, content: "Look at this" };

      await collect(runtime, request({ threadId, history: [message] }));
      await collect(
        runtime,
        request({
          threadId,
          prompt: "next",
          history: [
            {
              ...message,
              images: [{ name: "p.png", mimeType: "image/png", data: new Uint8Array([4, 5]) }],
            },
          ],
        }),
      );

      const prompt = requests("session/prompt")[1]?.params as {
        prompt: Array<{ type: string; text?: string; data?: string }>;
      };
      expect(prompt.prompt).toContainEqual({ type: "image", mimeType: "image/png", data: "BAU=" });
      // On its own, it is still named as an earlier message's image.
      expect(prompt.prompt.at(-1)?.text).toContain("1. From [User]: Look at this");
    });
  });

  it("keeps screen tools and images from a CLI that does not pass images on", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    await collect(
      runtime,
      request({
        prompt: "weather",
        tools: [
          ...TOOLS,
          {
            name: "computer_observe",
            description: "Take a screenshot.",
            inputSchema: { type: "object", properties: {} },
          },
        ],
        currentTurnImages: [
          { name: "photo.png", mimeType: "image/png", data: new Uint8Array([1, 2, 3]) },
        ],
      }),
    );

    expect(recorded().find((event) => event.type === "tools")?.names).toEqual([
      "get_weather",
      "send_note",
    ]);
    const prompt = requests("session/prompt")[0]?.params as { prompt: Array<{ type: string }> };
    expect(prompt.prompt.map((block) => block.type)).toEqual(["text"]);
  });

  it("applies thought_level config options for thinkingLevel choices", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor({ supportsThinking: true }), {
      accessCheck: allowed,
    });

    await collect(
      runtime,
      request({
        model: { provider: "fake-agent", id: "fake/large", thinkingLevel: "high" },
      }),
    );

    expect(requests("session/set_config_option").map((event) => event.params)).toEqual([
      expect.objectContaining({ configId: "model", value: "fake/large" }),
      expect.objectContaining({ configId: "thought_level", value: "high" }),
    ]);
  });

  it("clamps minimal and max thinking levels to the closest available thought_level option", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor({ supportsThinking: true }), {
      accessCheck: allowed,
    });

    await collect(
      runtime,
      request({
        model: { provider: "fake-agent", id: "fake/default", thinkingLevel: "minimal" },
      }),
    );
    await collect(
      runtime,
      request({
        model: { provider: "fake-agent", id: "fake/default", thinkingLevel: "max" },
      }),
    );

    const thoughtCalls = requests("session/set_config_option")
      .map((event) => event.params as { configId: string; value: string })
      .filter((params) => params.configId === "thought_level");
    expect(thoughtCalls.map((params) => params.value)).toEqual(["low", "xhigh"]);
  });

  it("maps legacy suffixed model ids to base model plus thought_level", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor({ supportsThinking: true }), {
      accessCheck: allowed,
    });

    await collect(
      runtime,
      request({
        model: { provider: "fake-agent", id: "fake/large-low" },
      }),
    );

    expect(requests("session/set_config_option").map((event) => event.params)).toEqual([
      expect.objectContaining({ configId: "model", value: "fake/large" }),
      expect.objectContaining({ configId: "thought_level", value: "low" }),
    ]);
  });

  it("maps base model plus thinkingLevel to suffixed ACP model ids when no thought_level option exists", async () => {
    const runtime = acpAgentRuntime(
      fallback,
      descriptor({
        supportsThinking: true,
        sessionMeta: () => ({ fake: { suffixedModelsOnly: true } }),
      }),
      { accessCheck: allowed },
    );

    await collect(
      runtime,
      request({
        model: { provider: "fake-agent", id: "fake/neon", thinkingLevel: "high" },
      }),
    );
    await collect(
      runtime,
      request({
        model: { provider: "fake-agent", id: "fake/neon", thinkingLevel: "low" },
      }),
    );

    // High matches the already-selected `fake/neon-high` (no redundant switch); Low switches to `fake/neon`.
    expect(requests("session/set_config_option").map((event) => event.params)).toEqual([
      expect.objectContaining({ configId: "model", value: "fake/neon" }),
    ]);
  });

  it("passes accountId as profileId to launch and isolates cached sessions per account", async () => {
    const launchedProfiles: Array<string | undefined> = [];
    const runtime = acpAgentRuntime(
      fallback,
      descriptor({
        async launch({ files, instructions, toolServer, env, profileId }) {
          launchedProfiles.push(profileId);
          return { args: [FAKE_AGENT, recordFile, files, instructions, toolServer], env };
        },
      }),
      { accessCheck: allowed },
    );
    const threadId = `thread-${randomUUID()}`;
    const accountA = randomUUID();
    const accountB = randomUUID();

    await collect(
      runtime,
      request({
        threadId,
        model: {
          provider: "fake-agent",
          id: "fake/large",
          oauth: {
            credential: {
              type: "oauth",
              access: `fake-agent:${accountA}`,
              refresh: `fake-agent:${accountA}`,
              expires: Number.MAX_SAFE_INTEGER,
              accountId: accountA,
            },
          },
        },
      }),
    );
    await collect(
      runtime,
      request({
        threadId,
        model: {
          provider: "fake-agent",
          id: "fake/large",
          oauth: {
            credential: {
              type: "oauth",
              access: `fake-agent:${accountB}`,
              refresh: `fake-agent:${accountB}`,
              expires: Number.MAX_SAFE_INTEGER,
              accountId: accountB,
            },
          },
        },
      }),
    );

    expect(launchedProfiles).toEqual([accountA, accountB]);
    expect(requests("session/new")).toHaveLength(2);
    expect(requests("session/resume")).toHaveLength(0);
  });

  it("claims pending steering messages before prompting and delivers them once without duplicating history", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    const claimedSeenCalls: string[][] = [];

    await collect(
      runtime,
      request({
        threadId,
        prompt: "Review the follow-up.",
        sourceMessageId: "msg-steer-1",
        history: [
          { id: "msg-1", role: "user", content: "Initial request." },
          { id: "msg-steer-1", role: "user", content: "Switch reasoning to low." },
        ],
        async claimSteering(seenIds) {
          claimedSeenCalls.push(seenIds);
          return [
            {
              id: "steer-1",
              messageId: "msg-steer-1",
              text: "Switch reasoning to low.",
              origin: "user",
            },
          ];
        },
      }),
    );

    await collect(
      runtime,
      request({
        threadId,
        prompt: "Next question.",
        sourceMessageId: "msg-2",
        history: [
          { id: "msg-1", role: "user", content: "Initial request." },
          { id: "msg-steer-1", role: "user", content: "Switch reasoning to low." },
          { id: "msg-2", role: "user", content: "Next question." },
        ],
        async claimSteering(seenIds) {
          claimedSeenCalls.push(seenIds);
          return [];
        },
      }),
    );

    expect(claimedSeenCalls).toEqual([[], []]);
    const prompts = requests("session/prompt").map((event) =>
      ((event.params as { prompt: Array<{ text?: string }> }).prompt ?? [])
        .map((block) => block.text ?? "")
        .join("\n"),
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("Additional user context:\nSwitch reasoning to low.");
    expect(prompts[0]?.match(/Switch reasoning to low\./g)).toHaveLength(1);
    expect(prompts[1]).toBe("Next question.");
  });

  it("does not duplicate a webhook or routine continuation prompt already carried as source steering", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;

    await collect(
      runtime,
      request({
        threadId,
        prompt: "Webhook payload arrived.",
        sourceMessageId: "msg-webhook-1",
        history: [{ id: "msg-webhook-1", role: "user", content: "Webhook payload arrived." }],
        async claimSteering() {
          return [
            {
              id: "steer-webhook-1",
              messageId: "msg-webhook-1",
              text: "Webhook payload arrived.",
              origin: "webhook",
            },
          ];
        },
      }),
    );

    const prompt = (
      (
        requests("session/prompt")[0]?.params as
          | {
              prompt?: Array<{ text?: string }>;
            }
          | undefined
      )?.prompt ?? []
    )
      .map((block) => block.text ?? "")
      .join("\n");
    expect(prompt).toBe("Webhook payload arrived.");
  });

  it("records claimed steering images under their own message ids so later turns do not resend them", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor({ acceptsImages: true }), {
      accessCheck: allowed,
    });
    const threadId = `thread-${randomUUID()}`;
    const photo = { name: "steer.png", mimeType: "image/png" as const, data: new Uint8Array([42]) };

    await collect(
      runtime,
      request({
        threadId,
        prompt: "Review the follow-up.",
        sourceMessageId: "msg-source",
        history: [{ id: "msg-steer-img", role: "user", content: "Look at this.", images: [photo] }],
        async claimSteering() {
          return [
            {
              id: "steer-img-1",
              messageId: "msg-steer-img",
              text: "Look at this.",
              images: [photo],
              origin: "user",
            },
          ];
        },
      }),
    );

    await collect(
      runtime,
      request({
        threadId,
        prompt: "Anything else?",
        sourceMessageId: "msg-next",
        history: [
          { id: "msg-steer-img", role: "user", content: "Look at this.", images: [photo] },
          { id: "msg-next", role: "user", content: "Anything else?" },
        ],
        async claimSteering() {
          return [];
        },
      }),
    );

    const firstBlocks =
      (requests("session/prompt")[0]?.params as { prompt?: Array<{ type: string }> } | undefined)
        ?.prompt ?? [];
    const secondBlocks =
      (requests("session/prompt")[1]?.params as { prompt?: Array<{ type: string }> } | undefined)
        ?.prompt ?? [];
    expect(firstBlocks.filter((block) => block.type === "image")).toHaveLength(1);
    expect(secondBlocks.map((block) => block.type)).toEqual(["text"]);
  });

  it("labels non-user steering origins with their external source instead of user context", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;

    await collect(
      runtime,
      request({
        threadId,
        prompt: "Continue working.",
        sourceMessageId: "msg-main",
        history: [{ id: "msg-main", role: "user", content: "Continue working." }],
        async claimSteering() {
          return [
            {
              id: "steer-webhook",
              messageId: "msg-w",
              text: "Deploy finished.",
              origin: "webhook",
            },
            {
              id: "steer-messaging",
              messageId: "msg-m",
              text: "Ping from Slack.",
              origin: "messaging",
            },
            {
              id: "steer-member",
              messageId: "msg-p",
              text: "Teammate note.",
              origin: "member",
            },
            {
              id: "steer-routine",
              messageId: "msg-r",
              text: "Scheduled check.",
              origin: "routine",
            },
            {
              id: "steer-user",
              messageId: "msg-u",
              text: "Owner follow-up.",
              origin: "user",
            },
          ];
        },
      }),
    );

    const promptText = (
      (requests("session/prompt")[0]?.params as { prompt?: Array<{ text?: string }> } | undefined)
        ?.prompt ?? []
    )
      .map((block) => block.text ?? "")
      .join("\n---\n");

    expect(promptText).toContain(
      "A message arrived from a webhook while you were working:\n\nDeploy finished.",
    );
    expect(promptText).toContain(
      "A message arrived from a connected chat while you were working:\n\nPing from Slack.",
    );
    expect(promptText).toContain(
      "A message arrived from another member of this chat while you were working:\n\nTeammate note.",
    );
    expect(promptText).toContain(
      "A message arrived from your scheduled task while you were working:\n\nScheduled check.",
    );
    expect(promptText).toContain("Additional user context:\nOwner follow-up.");
    expect(promptText).not.toContain("Additional user context:\nDeploy finished.");
  });

  it("leaves every other model to the runtime it wraps", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    const { text } = await collect(
      runtime,
      request({ model: { provider: "openrouter", id: "some/model" } }),
    );

    expect(text).toBe("from the fallback");
    expect(recorded()).toHaveLength(0);
  });
});
