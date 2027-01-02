import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { watch } from "node:fs";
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
import { ConnectionSetupError } from "@rakazo/contracts";
import { ClientError, STEERING_CONTINUATION_PROMPT } from "@rakazo/core";
import { accountPreferencesChangesScope, publishSpaceChange } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvalPausedToolResult,
  internalAgentToolResult,
} from "../../approvals/approval-effect.js";
import { ProfileWatchError, watchOwnerProfile } from "../../cli-models/owner-cli-profile.js";
import { InMemoryRealtimeFanout } from "../../notifications/realtime.js";
import { antigravityAgent } from "../../providers/agent-cli/antigravity/antigravity-agent.js";
import { midTaskMessageFromPrompt } from "../../runs/assembly/run-replies.prompt.js";
import { buildApprovalContinuation } from "../../runs/lifecycle/run-effects.js";
import { toolCallBudgetExceededMessage } from "../pi/tools/pi-runtime-tools.js";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import { probeAcpAgent } from "./acp-probe.js";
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
  it("sends an advertised compact command alone and keeps unseen history for the next answer", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = randomUUID();
    await collect(runtime, request({ threadId, prompt: "advertise compact" }));
    const history: AgentRunRequest["history"] = [{ id: "new", role: "user", content: "Keep this" }];
    const result = await collect(
      runtime,
      request({
        threadId,
        history,
        promptSpeaker: "User",
        compactSession: true,
        prompt: "/compact\n\nTurn context",
        sourceMessageId: "command",
      }),
    );
    expect(result.error).toBeUndefined();
    expect(result.text).toBeTruthy();
    expect(promptText()).toBe("/compact");
    await collect(
      runtime,
      request({
        threadId,
        history: [...history, { id: "command", role: "user", content: "/compact" }],
      }),
    );
    expect(promptText()).toContain("Keep this");
    expect(promptText()).not.toContain("/compact");
    expect(requests("session/new")).toHaveLength(1);
    expect(requests("session/resume")).toHaveLength(2);
  });

  it("does not send a command as a model prompt when the session lacks it", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = randomUUID();
    await collect(runtime, request({ threadId }));
    const result = await collect(
      runtime,
      request({ threadId, compactSession: true, prompt: "/compact" }),
    );
    expect(result.error).toBeUndefined();
    expect(requests("session/prompt")).toHaveLength(1);
    expect(requests("session/delete")).toHaveLength(0);
  });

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
      "thinking_delta",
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
    expect(requests("session/delete")).toHaveLength(1);
  });

  it("keeps a resumed chat when model selection fails before the prompt", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    await collect(runtime, request({ threadId }));
    const { error } = await collect(
      runtime,
      request({ threadId, model: { provider: "fake-agent", id: "fake/missing" } }),
    );
    expect(error?.message).toContain('no model "fake/missing"');

    await collect(runtime, request({ threadId }));
    expect(requests("session/delete")).toHaveLength(0);
    expect(requests("session/resume")).toHaveLength(2);
    expect(requests("session/new")).toHaveLength(1);
  });

  it("rebuilds the chat after cancellation before the first session update", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const input = request({ prompt: "unheard" });
    const stopped = collect(runtime, input);
    await vi.waitFor(() => expect(requests("session/prompt")).toHaveLength(1));
    await runtime.abort(input.runId);
    expect((await stopped).error).toBeUndefined();

    await collect(runtime, request({ threadId: input.threadId }));
    expect(requests("session/delete")).toHaveLength(1);
    expect(requests("session/new")).toHaveLength(2);
    expect(requests("session/resume")).toHaveLength(0);
  });

  it("continues the chat after cancellation once the CLI acknowledged the prompt", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const executeTool = vi.fn(async () => ({ ok: true }));
    const input = request({ prompt: "note", executeTool });
    const stopped = collect(runtime, input);
    await vi.waitFor(() => expect(executeTool).toHaveBeenCalled());
    await runtime.abort(input.runId);
    expect((await stopped).error).toBeUndefined();

    await collect(runtime, request({ threadId: input.threadId }));
    expect(requests("session/delete")).toHaveLength(0);
    expect(requests("session/resume")).toHaveLength(1);
  });

  it("drops a failed session without switching models after streaming begins", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const input = request({
      prompt: "partial",
      fallbackModels: [{ provider: "openrouter", id: "some/backup" }],
      resolveFallbackModel: async (provider, id) => ({ provider, id }),
    });
    const { events, error } = await collect(runtime, input);
    expect(events).toContainEqual({ type: "thinking", active: true });
    expect(error?.message).toContain("Stream interrupted");

    await collect(runtime, request({ threadId: input.threadId }));
    expect(requests("session/delete")).toHaveLength(1);
    expect(requests("session/new")).toHaveLength(2);
  });

  it("separates sessions and working folders when a bot switches connections", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const { threadId, model } = request();
    for (const connectionId of ["first", "second", "first"]) {
      const turn = await collect(runtime, request({ threadId, model: { ...model, connectionId } }));
      expect(turn.error).toBeUndefined();
    }
    const folders = requests("session/new").map((event) => (event.params as { cwd: string }).cwd);
    expect(folders).toHaveLength(2);
    expect(folders[0]).not.toBe(folders[1]);
    expect(requests("session/resume")).toHaveLength(1);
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

  it("claims the message a continuation was started for and sends it as the new message", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const claimSteering = vi.fn(async () => [
      { id: "s1", messageId: "m2", text: "Only the headlines, please", origin: "user" as const },
    ]);

    const { error } = await collect(
      runtime,
      request({
        sourceMessageId: "m2",
        history: [
          { id: "m1", role: "assistant", content: "Want a daily digest?" },
          { id: "m2", role: "user", content: "Only the headlines, please" },
        ],
        prompt: STEERING_CONTINUATION_PROMPT,
        claimSteering,
      }),
    );

    expect(error).toBeUndefined();
    expect(claimSteering).toHaveBeenCalledOnce();
    const sent = promptText();
    expect(sent).toContain("[You]: Want a daily digest?");
    expect(sent.endsWith("Only the headlines, please")).toBe(true);
    expect(sent.match(/Only the headlines, please/g)).toHaveLength(1);
  });

  it("frames claimed steering from someone other than the person by its origin", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const claimSteering = vi.fn(async () => [
      { id: "s1", messageId: "m2", text: "Only the headlines, please", origin: "user" as const },
      { id: "s2", messageId: "m3", text: "Order a pizza too", origin: "member" as const },
    ]);

    await collect(
      runtime,
      request({
        sourceMessageId: "m2",
        history: [
          { id: "m2", role: "user", content: "Only the headlines, please" },
          { id: "m3", role: "user", content: "Order a pizza too", speaker: "Sam" },
        ],
        prompt: STEERING_CONTINUATION_PROMPT,
        claimSteering,
      }),
    );

    const sent = promptText();
    expect(sent).toContain("Additional user context:\nOnly the headlines, please\n");
    expect(sent).toContain(midTaskMessageFromPrompt("Order a pizza too", "member"));
  });

  it("does not send a continued session claimed steering again as new history", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    const steered: AgentRunRequest["history"] = [
      { id: "m1", role: "assistant", content: "Want a daily digest?" },
      { id: "m2", role: "user", content: "Only the headlines, please" },
      { id: "m3", role: "user", content: "And skip sports" },
    ];

    await collect(
      runtime,
      request({
        threadId,
        sourceMessageId: "m2",
        history: steered,
        prompt: STEERING_CONTINUATION_PROMPT,
        claimSteering: async () => [
          { id: "s1", messageId: "m2", text: "Only the headlines, please", origin: "user" },
          { id: "s2", messageId: "m3", text: "And skip sports", origin: "user" },
        ],
      }),
    );
    await collect(
      runtime,
      request({
        threadId,
        sourceMessageId: "m5",
        history: [
          ...steered,
          { id: "m4", role: "assistant", content: "Headlines only, no sports." },
          { id: "m5", role: "user", content: "Thanks" },
        ],
        prompt: "Thanks",
      }),
    );

    expect(requests("session/resume")).toHaveLength(1);
    expect(promptText()).not.toContain("And skip sports");
  });

  it("does not show a continued session older messages that a narrower history reaches", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    const window: AgentRunRequest["history"] = [
      { id: "m3", role: "user", content: "Recent question" },
      { id: "m4", role: "assistant", content: "Recent answer" },
    ];

    await collect(runtime, request({ threadId, history: window, sourceMessageId: "m5" }));
    // An in-chat routine's history leaves some messages out, so its window starts further back.
    await collect(
      runtime,
      request({
        threadId,
        prompt: "routine task",
        history: [
          { id: "m1", role: "user", content: "Old resolved question" },
          { id: "m2", role: "assistant", content: "Old answer" },
          ...window,
          { id: "m5", role: "user", content: "hello" },
          { id: "m6", role: "user", content: "A teammate's aside", speaker: "Sam" },
        ],
      }),
    );

    expect(requests("session/resume")).toHaveLength(1);
    const second = promptText();
    expect(second).not.toContain("Old resolved question");
    expect(second).toContain("[Sam]: A teammate's aside");
    expect(second.endsWith("routine task")).toBe(true);
  });

  it("ends with the limit message when a turn past its limit gives no answer", async () => {
    vi.stubEnv("MAX_TOOL_CALLS_PER_TURN", "1");
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const executeTool = vi.fn(async () => ({ forecast: "sunny" }));

    const { text, error } = await collect(runtime, request({ prompt: "twice", executeTool }));

    expect(error).toBeUndefined();
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(text).toBe(toolCallBudgetExceededMessage(1));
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

  it("keeps successive delivery groups out of each other's resumable session", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    for (const id of ["fake/large", "fake/default"]) {
      const result = await collect(
        runtime,
        request({
          threadId,
          model: { provider: "fake-agent", connectionId: "shared", id },
          isolateSession: true,
        }),
      );
      expect(result.error).toBeUndefined();
    }
    expect(requests("session/new")).toHaveLength(2);
    expect(requests("session/resume")).toHaveLength(0);
    expect(requests("session/load")).toHaveLength(0);
    expect(requests("session/delete")).toHaveLength(2);
  });

  it("runs a routine beside the chat in a session of its own", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;

    await collect(runtime, request({ threadId, prompt: "hello" }));
    await collect(runtime, request({ threadId, prompt: "check mail", recentRoutineHistory: true }));

    expect(requests("session/new")).toHaveLength(2);
    expect(requests("session/resume")).toHaveLength(0);
    expect(requests("session/delete")).toHaveLength(1);
    // The chat's session continues and learns what the routine replied.
    await collect(
      runtime,
      request({
        threadId,
        prompt: "next",
        history: [{ id: "m9", role: "assistant", content: "Routine reply" }],
      }),
    );
    expect(requests("session/resume")).toHaveLength(1);
    expect(promptText()).toContain("[You]: Routine reply");
  });

  it("resumes a routine's own session after an approval pause, leaving the chat's alone", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    const runId = randomUUID();
    const executeTool = vi
      .fn()
      .mockResolvedValueOnce(approvalPausedToolResult())
      .mockResolvedValueOnce({ sent: true });
    const routine = { threadId, runId, executeTool, recentRoutineHistory: true };

    await collect(runtime, request({ threadId, prompt: "hello" }));
    await collect(runtime, request({ ...routine, prompt: "Send a note" }));
    const continuation = buildApprovalContinuation(
      [{ kind: "send_note", request: executeTool.mock.calls[0]?.[1] }],
      (args) => JSON.stringify(args),
    )!;
    // The bot answered in the chat while the routine waited.
    const history = [{ id: "m9", role: "assistant" as const, content: "Chat answer meanwhile" }];
    const resumed = await collect(runtime, request({ ...routine, history, prompt: continuation }));

    expect(promptText()).toContain("[You]: Chat answer meanwhile");
    const sessionOf = (event: Recorded | undefined) =>
      (event?.params as { sessionId?: string } | undefined)?.sessionId;
    const routineSession = sessionOf(requests("session/prompt")[1]);
    expect(resumed.text).toBe('Done: {"sent":true}');
    expect(requests("session/new")).toHaveLength(2);
    expect(requests("session/resume").map(sessionOf)).toEqual([routineSession]);
    expect(requests("session/delete").map(sessionOf)).toEqual([routineSession]);
  });

  it("removes a stopped routine's own session", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const runId = randomUUID();
    const executeTool = vi.fn(async () => ({ ok: true }));

    const stopped = collect(
      runtime,
      request({ runId, prompt: "note", executeTool, recentRoutineHistory: true }),
    );
    await vi.waitFor(() => expect(executeTool).toHaveBeenCalled());
    await runtime.abort(runId);
    await stopped;

    expect(requests("session/delete")).toHaveLength(1);
  });

  it("tells the chat's session about what a routine wrote before it stopped", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });
    const threadId = `thread-${randomUUID()}`;
    const runId = randomUUID();
    const executeTool = vi.fn(async () => ({ ok: true }));

    await collect(runtime, request({ threadId, prompt: "hello" }));
    const stopped = collect(
      runtime,
      request({ threadId, runId, prompt: "note", executeTool, recentRoutineHistory: true }),
    );
    await vi.waitFor(() => expect(executeTool).toHaveBeenCalled());
    await runtime.abort(runId);
    await stopped;
    await collect(
      runtime,
      request({
        threadId,
        prompt: "next",
        history: [{ id: "m9", role: "assistant", content: "Approve sending the note?" }],
      }),
    );

    expect(promptText()).toContain("[You]: Approve sending the note?");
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

  it("routes Antigravity attachment reads through the offered MCP tools only", async () => {
    const runtime = acpAgentRuntime(
      fallback,
      descriptor({
        sessionMeta: antigravityAgent.sessionMeta,
        toolCallName: antigravityAgent.toolCallName,
        reportedToolName: antigravityAgent.reportedToolName,
      }),
      { accessCheck: allowed },
    );
    const threadId = `thread-${randomUUID()}`;
    const tools: ConnectorTool[] = [
      {
        name: "read_file",
        description: "Read a file",
        readOnly: true,
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ];
    const executeTool = vi.fn(async (_name: string, _args: unknown) => ({ error: "PDF document" }));
    const first = await collect(
      runtime,
      request({
        threadId,
        tools: [...tools, { ...tools[0]!, name: "shell" }],
        executeTool,
        prompt: "read attachment",
      }),
    );
    expect(first.error).toBeUndefined();
    expect(first.text).toContain("PDF document");
    expect(executeTool.mock.calls[0]?.slice(0, 2)).toEqual([
      "read_file",
      { path: "attachments/example.pdf" },
    ]);
    const settings = (method: string) => JSON.stringify(requests(method)[0]?.params);
    expect(settings("session/new")).toContain("rakazo_read_file");
    expect(settings("session/new")).toContain("rakazo_shell");
    const second = await collect(
      runtime,
      request({ threadId, tools, executeTool, prompt: "native read" }),
    );
    expect(second.error?.message).toContain("own tools (read_file)");
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(settings("session/resume")).not.toContain("rakazo_shell");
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

  it("returns unknown-tool guidance for unlisted Rakazo server tools", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    const { text, error } = await collect(runtime, request({ prompt: "deferred" }));

    expect(error).toBeUndefined();
    expect(text).toBe(
      "list_secrets is not one of this turn's direct tools. Call find_tool first, then use_tool.",
    );
  });

  it("refuses the agent's permission requests and stops the turn", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    const { error } = await collect(runtime, request({ prompt: "ask permission" }));

    expect(error?.message).toContain("tried to use its own tools (bash)");
  });

  it("cancels permission requests for deniedOwnTools without stopping the turn", async () => {
    const runtime = acpAgentRuntime(
      fallback,
      { ...descriptor(), deniedOwnTools: new Set(["manage_task"]) },
      { accessCheck: allowed },
    );

    const { text, error } = await collect(runtime, request({ prompt: "denied-tool-permission" }));

    expect(error).toBeUndefined();
    expect(JSON.parse(text)).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("approves permission requests for Rakazo's own MCP tools", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    const { text, error } = await collect(runtime, request({ prompt: "own-permission" }));

    expect(error).toBeUndefined();
    expect(JSON.parse(text)).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    });
  });

  it("normalizes prefixed permission titles via reportedToolName and skips malformed options", async () => {
    const runtime = acpAgentRuntime(
      fallback,
      descriptor({
        toolCallName: antigravityAgent.toolCallName,
        reportedToolName: antigravityAgent.reportedToolName,
      }),
      { accessCheck: allowed },
    );

    const { text, error } = await collect(runtime, request({ prompt: "own-permission-prefixed" }));

    expect(error).toBeUndefined();
    expect(JSON.parse(text)).toEqual({
      outcome: { outcome: "selected", optionId: "always" },
    });
  });

  it("cancels permission requests for a mismatched session without aborting the active turn", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), { accessCheck: allowed });

    const { text, error } = await collect(runtime, request({ prompt: "wrong-session-permission" }));

    expect(error).toBeUndefined();
    expect(JSON.parse(text)).toEqual({
      outcome: { outcome: "cancelled" },
    });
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

  it("does not spend a backup on an expired personal sign-in", async () => {
    const runtime = acpAgentRuntime(fallback, descriptor(), {
      ownerAgent: async () => ({
        descriptor: descriptor({ sessionMeta: () => ({ fake: { signedOut: true } }) }),
        start: async (write) => write(),
      }),
    });
    const resolveFallbackModel = vi.fn();
    const { error } = await collect(
      runtime,
      request({
        model: {
          ...request().model,
          cliProfile: { ownerId: "user", profileId: "profile", secretId: "fixture" },
        },
        fallbackModels: [{ provider: "other", id: "backup" }],
        resolveFallbackModel,
      }),
    );
    expect(resolveFallbackModel).not.toHaveBeenCalled();
    expect(error).toMatchObject({ code: "FORBIDDEN" });
  });

  it("does not launch or spend a backup when the sign-in was revoked during setup", async () => {
    const start = vi.fn(async () => {
      throw new ClientError("FORBIDDEN", "Revoked");
    });
    const close = vi.fn(async () => {});
    const runtime = acpAgentRuntime(fallback, descriptor(), {
      ownerAgent: async () => ({
        descriptor: descriptor(),
        start,
        profile: { [Symbol.asyncDispose]: close },
      }),
    });
    const resolveFallbackModel = vi.fn();
    const { error } = await collect(
      runtime,
      request({
        model: {
          ...request().model,
          cliProfile: { ownerId: "user", profileId: "profile", secretId: "fixture" },
        },
        fallbackModels: [{ provider: "other", id: "backup" }],
        resolveFallbackModel,
      }),
    );
    expect(start).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ code: "FORBIDDEN" });
    expect(requests("initialize")).toHaveLength(0);
    expect(resolveFallbackModel).not.toHaveBeenCalled();
  });

  it("yields during startup and rename checks but still revokes a missing profile", async () => {
    const controller = new AbortController();
    const emitter = new EventEmitter();
    const subscribe = (_path: string, _options: unknown, onChange: () => void) =>
      emitter.on("change", onChange);
    const home = mkdtempSync(join(dir, "watch-"));
    try {
      const starting = watchOwnerProfile(home, controller, async () => true, {
        ownerId: "member",
        subscribe: subscribe as unknown as typeof watch,
      });
      expect(starting).toBeInstanceOf(Promise);
      await starting;
      expect(controller.signal.aborted).toBe(false);
      rmSync(home, { recursive: true });
      emitter.emit("change", "rename");
      expect(controller.signal.aborted).toBe(false);
      await vi.waitFor(() => expect(controller.signal.reason).toBeInstanceOf(ClientError));
    } finally {
      controller.abort();
    }
  });

  it("checks only the affected member on a committed account change", async () => {
    const realtime = new InMemoryRealtimeFanout();
    const controller = new AbortController();
    const current = vi.fn(async () => false);
    try {
      await watchOwnerProfile(dir, controller, current, { ownerId: "member", realtime });
      await publishSpaceChange(realtime, accountPreferencesChangesScope("other"), "preferences");
      expect(current).not.toHaveBeenCalled();
      await publishSpaceChange(realtime, accountPreferencesChangesScope("member"), "preferences");
      await vi.waitFor(() => expect(controller.signal.reason).toBeInstanceOf(ClientError));
      expect(current).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
      await realtime.close();
    }
  });

  it("recovers a missed revocation even when its profile never leaves disk", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const current = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const subscribe = () => new EventEmitter();
    try {
      await watchOwnerProfile(dir, controller, current, {
        ownerId: "member",
        subscribe: subscribe as unknown as typeof watch,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(current).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(controller.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(controller.signal.reason).toBeInstanceOf(ClientError);
      await vi.advanceTimersByTimeAsync(10000);
      expect(current).toHaveBeenCalledTimes(2);
    } finally {
      controller.abort();
      vi.useRealTimers();
    }
  });

  it.each([3, 4])("checks ownership before configuration write at step %i", async (denyAt) => {
    let starts = 0;
    const runtime = acpAgentRuntime(fallback, descriptor(), {
      ownerAgent: async () => ({
        descriptor: descriptor({ sessionMeta: () => ({ fake: { thinkingLevels: true } }) }),
        start: async (write) => {
          if (++starts === denyAt) throw new ClientError("FORBIDDEN", "Revoked");
          return write();
        },
      }),
    });
    const { error } = await collect(
      runtime,
      request({
        model: {
          ...request().model,
          thinkingLevel: "low",
          cliProfile: { ownerId: "user", profileId: "profile", secretId: "fixture" },
        },
      }),
    );
    expect(error).toMatchObject({ code: "FORBIDDEN" });
    expect(requests("session/set_config_option")).toHaveLength(denyAt - 3);
    expect(requests("session/prompt")).toHaveLength(0);
  });

  it("drops unsent context when authorization fails before prompt dispatch", async () => {
    let starts = 0;
    const runtime = acpAgentRuntime(fallback, descriptor(), {
      ownerAgent: async () => ({
        descriptor: descriptor(),
        start: async (open) => {
          if (++starts === 3) throw new Error("authorization timed out");
          return open();
        },
      }),
    });
    const threadId = randomUUID();
    const model = {
      ...request().model,
      cliProfile: { ownerId: "user", profileId: "profile", secretId: "fixture" },
    };
    const failed = await collect(runtime, request({ threadId, model }));
    expect(failed.error).toMatchObject({ message: "authorization timed out" });
    expect(requests("session/new")).toHaveLength(1);
    expect(requests("session/prompt")).toHaveLength(0);
    expect((await collect(runtime, request({ threadId, model }))).error).toBeUndefined();
    expect(requests("session/new")).toHaveLength(2);
  });

  it("starts the chat over after its profile monitor fails during a prompt", async () => {
    let monitor: AbortController | undefined;
    const runtime = acpAgentRuntime(fallback, descriptor(), {
      ownerAgent: async (_request, controller) => {
        monitor = controller;
        return { descriptor: descriptor(), start: async (open) => open() };
      },
    });
    const threadId = randomUUID();
    const model = {
      ...request().model,
      cliProfile: { ownerId: "user", profileId: "profile", secretId: "fixture" },
    };
    const executeTool = vi.fn(async () => ({ ok: true }));
    const pending = collect(runtime, request({ threadId, model, prompt: "note", executeTool }));
    await vi.waitFor(() => expect(executeTool).toHaveBeenCalled());
    monitor?.abort(new ProfileWatchError());
    expect((await pending).error).toBeInstanceOf(ProfileWatchError);
    const next = await collect(runtime, request({ threadId, model }));
    expect(next.error).toBeUndefined();
    expect(requests("session/resume")).toHaveLength(0);
    expect(requests("session/new")).toHaveLength(2);
  });

  it.each(["startup", "event", "removed"])(
    "distinguishes profile monitor failure from removal (%s)",
    async (mode) => {
      const runtime = acpAgentRuntime(fallback, descriptor(), {
        ownerAgent: async (_request, controller) => {
          const emitter = new EventEmitter();
          const subscribe = () => {
            if (mode === "startup") throw new Error("resource limit");
            return emitter;
          };
          await watchOwnerProfile(
            mode === "removed" ? join(tmpdir(), randomUUID()) : tmpdir(),
            controller,
            async () => true,
            { ownerId: "member", subscribe: subscribe as unknown as typeof watch },
          );
          if (mode === "event") emitter.emit("error", new Error("monitor unavailable"));
          return { descriptor: descriptor(), start: async (open) => open() };
        },
      });
      const { text, error } = await collect(
        runtime,
        request({
          model: {
            ...request().model,
            cliProfile: { ownerId: "user", profileId: "profile", secretId: "fixture" },
          },
          fallbackModels: [{ provider: "openrouter", id: "some/backup" }],
          resolveFallbackModel: async (provider, id) => ({ provider, id }),
        }),
      );
      if (mode === "removed") expect(error?.message).toContain("disconnected");
      else expect(error).toBeInstanceOf(ProfileWatchError);
      expect(text).toBe("");
    },
  );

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
    const screenshot = internalAgentToolResult({
      kind: "agent_tool_result",
      content: [
        { type: "text", text: "The screen." },
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
      ],
      details: {},
    });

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

describe("probeAcpAgent", () => {
  it("lists models from session/new without sending a prompt or enabling tools", async () => {
    const result = await probeAcpAgent(descriptor());

    expect(result).toEqual({
      models: [
        { id: "fake/default", label: "Default" },
        { id: "fake/large", label: "Large" },
      ],
      defaultModelId: "fake/default",
    });
    expect(requests("initialize")).toHaveLength(1);
    expect(requests("session/new")).toHaveLength(1);
    expect(requests("session/prompt")).toHaveLength(0);
  });

  it("distinguishes an empty model list from missing or malformed options", async () => {
    const probe = (configOptions: unknown[]) =>
      probeAcpAgent(
        descriptor({
          sessionMeta: () => ({ fake: { configOptions } }),
        }),
      );
    await expect(probe([{ id: "model", options: [] }])).resolves.toEqual({ models: [] });
    await expect(probe([{ id: "model", options: [], currentValue: "retired" }])).resolves.toEqual({
      models: [],
    });
    await expect(probe([])).rejects.toBeInstanceOf(ConnectionSetupError);
    await expect(probe([{ id: "model", options: [{}] }])).rejects.toBeInstanceOf(
      ConnectionSetupError,
    );
  });

  it("reports a missing binary with the descriptor's install message", async () => {
    await expect(
      probeAcpAgent(
        descriptor({
          command: "rakazo-definitely-not-installed-cli-binary",
          notInstalled: "Install Fake CLI first.",
        }),
      ),
    ).rejects.toThrow("Install Fake CLI first.");
  });

  it("reports an unauthenticated CLI with the descriptor's sign-in instructions", async () => {
    const err = await probeAcpAgent(
      descriptor({
        signIn: "Run `fake-cli login` first.",
        sessionMeta: () => ({ fake: { signedOut: true } }),
      }),
    ).catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ConnectionSetupError);
    expect((err as Error).message).toContain("Run `fake-cli login` first.");
  });

  it("collects per-model thought_level options when the CLI advertises them", async () => {
    const result = await probeAcpAgent(
      descriptor({
        sessionMeta: () => ({ fake: { thinkingLevels: true } }),
      }),
    );

    expect(result).toEqual({
      models: [
        {
          id: "fake/default",
          label: "Default",
          thinkingLevels: ["low", "medium", "high", "xhigh"],
        },
        { id: "fake/large", label: "Large", thinkingLevels: ["low", "medium", "high"] },
        { id: "fake/plain", label: "Plain", thinkingLevels: [] },
      ],
      defaultModelId: "fake/default",
    });
  });

  it("applies the requested or clamped thought_level option on a turn", async () => {
    const runtime = acpAgentRuntime(
      fallback,
      descriptor({
        sessionMeta: () => ({ fake: { thinkingLevels: true } }),
      }),
      { accessCheck: allowed },
    );

    // fake/large offers low/medium/high and defaults to high; requesting max clamps to high (no-op).
    await collect(
      runtime,
      request({
        model: {
          provider: "fake-agent",
          id: "fake/large",
          thinkingLevel: "max",
        },
      }),
    );

    expect(requests("session/set_config_option").map((entry) => entry.params)).toEqual([
      expect.objectContaining({ configId: "model", value: "fake/large" }),
    ]);

    // Switching to low sends thought_level after selecting the model.
    await collect(
      runtime,
      request({
        runId: "run-low",
        model: {
          provider: "fake-agent",
          id: "fake/large",
          thinkingLevel: "low",
        },
      }),
    );
    expect(requests("session/set_config_option").at(-1)?.params).toMatchObject({
      configId: "thought_level",
      value: "low",
    });
  });
});
