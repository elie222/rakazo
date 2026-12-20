import { Agent, runToolCall } from "@earendil-works/pi-agent-core";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { splitToolHistory } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import {
  approvalPausedToolResult,
  internalAgentToolResult,
} from "../../../../approvals/approval-effect.js";
import { listDevicesTool } from "../../../../devices/tools/list-devices.tool-definition.js";
import { phoneAppUsageTool } from "../../../../devices/tools/phone-app-usage.tool-definition.js";
import { routineTimerNonce } from "../../../../routines/routine-coalescing.js";
import { prepareRoutineScript } from "../../../../routines/routine-script.js";
import type { RunContext } from "../../../../runs/assembly/run-context.js";
import {
  createReplyState,
  flushPendingTools,
  withReplyToolOutcomes,
} from "../../../../runs/lifecycle/run-progress.js";
import type { RuntimeEvent } from "../../../../runs/turn/run-turn.js";
import { onToolCalled } from "../../../../runs/turn/run-turn-tools.js";
import { keepToolStepResult } from "../../../../runs/turn/tool-step-calls.js";
import { serializeTurnCheckpoint } from "../../../../runs/turn/turn-checkpoint.js";
import {
  buildTurnCheckpoint,
  serializeCapturedTurnCheckpoint,
} from "../../pi-runtime-checkpoint.js";
import { HISTORY_ASSISTANT, NO_USAGE } from "../../pi-runtime-history.js";
import { createTurnOutput } from "../../pi-runtime-output.js";
import { preparePiTurn } from "../../pi-runtime-turn.js";
import type { ToolHost } from "../pi-runtime-tools.js";
import { toAgentTools } from "../pi-runtime-tools.js";
import { hostFor } from "../tool-host.fixture.js";
import { codeModeResult, codeModeRuntime } from "./code-mode.js";

function mailTools(host: ToolHost) {
  const tools = ["inbox", "save_draft"].map((name) => ({
    name,
    description: name,
    route: { connectorId: "mail", toolName: name },
    inputSchema: {
      type: "object",
      properties: { body: { type: "string" } },
      required: name === "save_draft" ? ["body"] : [],
    },
  }));
  host.request.tools = tools;
  return toAgentTools(tools, host);
}

function script(host: ToolHost) {
  return mailTools(host).find((tool) => tool.name === "code_mode");
}

it("omits a script's result from checkpoints only when it read the device directory", () => {
  const result = (name: string, text: string) => ({
    role: "toolResult" as const,
    toolName: "code_mode",
    toolCallId: name,
    timestamp: 0,
    isError: false,
    ...codeModeResult(text, { id: name, completed: [{ name, failed: false }] }),
  });
  const messages = [result("list_devices", "Fixture Laptop"), result("inbox", "ordinary result")];
  const saved = serializeTurnCheckpoint({
    version: 1,
    provider: "test",
    model: "test",
    systemPrompt: "",
    pendingToolCallId: "pending",
    messages,
  });
  expect(saved).not.toContain("Fixture Laptop");
  expect(saved).toContain("ordinary result");
  expect(messages[0]!.content).toEqual([{ type: "text", text: "Fixture Laptop" }]);
});

it.each([true, false])(
  "keeps directory inputs out of the next model request after access changes (child available: %s)",
  async (available) => {
    const deviceId = "fixture-phone-id";
    const execute = vi.fn(async (_name: string, args: unknown, _id: string) => args);
    const host = hostFor(execute);
    // A different deferred tool keeps use_tool available after the phone tool disappears.
    host.request.tools = available
      ? [phoneAppUsageTool]
      : [{ name: "user_computer_list", deferred: true, description: "List", inputSchema: {} }];
    const executionKey = JSON.stringify(["code", "script", 2]);
    const model = host.request.model;
    const assistant = {
      ...HISTORY_ASSISTANT,
      role: "assistant" as const,
      usage: structuredClone(NO_USAGE),
      timestamp: 1,
    };
    const checkpoint = buildTurnCheckpoint({
      stateMessages: [
        { role: "user", content: "Check usage", timestamp: 0 },
        {
          ...assistant,
          stopReason: "toolUse",
          content: [{ type: "toolCall", name: "code_mode", id: "script", arguments: {} }],
        },
      ],
      scriptExecution: {
        id: "script",
        completed: [{ name: "list_devices", failed: false }],
        pending: { name: "phone_app_usage", arguments: { deviceId } },
      },
      restoringCalls: false,
      tools: [],
      pendingToolCallId: executionKey,
      toolCallCount: 2,
      mainModelConfig: model,
      provider: model.provider,
      modelId: model.id,
      systemPrompt: "",
      representedHistoryIds: new Set(),
    });
    host.request.turnCheckpoint = serializeCapturedTurnCheckpoint(checkpoint, new Map());
    const tools = toAgentTools(host.request.tools, host);
    const turn = await preparePiTurn(host, tools);
    const requests: unknown[] = [];
    const agent = new Agent({
      initialState: { messages: turn.history, tools },
      streamFn(_model, context) {
        requests.push(context.messages);
        const stream = new AssistantMessageEventStream();
        stream.push({
          type: "done",
          reason: "stop",
          message: { ...assistant, stopReason: "stop", content: [{ type: "text", text: "Done" }] },
        });
        return stream;
      },
    });
    await turn.start(agent, createTurnOutput(host), () => tools);
    expect(execute).toHaveBeenCalledTimes(available ? 1 : 0);
    if (available)
      expect(execute.mock.calls[0]?.slice(0, 3)).toEqual([
        "phone_app_usage",
        { deviceId },
        JSON.stringify(["pi-tool", "main", executionKey]),
      ]);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests)).not.toContain(deviceId);
  },
);

describe.runIf(Boolean(codeModeRuntime("bot")))("isolated code mode", () => {
  it("runs a saved inbox script before the next model choice with fresh data and matching scope", async () => {
    const run = {
      trigger: "routine",
      userId: "one",
      spaceId: "space",
      botId: "bot",
      threadId: "thread",
      routineId: "timer",
      clientNonce: routineTimerNonce("timer", "2026-01-01T08:00:00.000Z"),
    };
    const state: { routineScript?: string } = {};
    const ctx = {
      run,
      fence: 1,
      source: {},
      thread: { historyCompactionGeneration: 0 },
      task: { prompt: "Daily summary" },
      bot: { instructions: "" },
      secrets: [],
      state,
      deps: {
        prisma: { run: { findFirst: async () => ({ status: "completed", task: { ...state } }) } },
      },
    } as unknown as RunContext;
    const first = hostFor(async () => ({ subject: "Yesterday" }));
    first.request.routineScript = await prepareRoutineScript(ctx, first.request, ctx.task.prompt);
    const code = 'return (await tools.call({name:"inbox"})).subject';
    await script(first)!.execute("initial", { code, save: true });
    expect(state.routineScript).toBeDefined();
    expect(state.routineScript).not.toContain("Yesterday");
    const today = hostFor(async () => ({ subject: "Today" }));
    vi.stubEnv("CODE_MODE_BOT_IDS", "other");
    try {
      expect(await prepareRoutineScript(ctx, today.request, ctx.task.prompt)).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
    run.userId = "two";
    expect((await prepareRoutineScript(ctx, today.request, ctx.task.prompt))?.code).toBeUndefined();
    run.userId = "one";
    ctx.task.prompt = "Changed";
    expect((await prepareRoutineScript(ctx, today.request, ctx.task.prompt))?.code).toBeUndefined();
    ctx.task.prompt = "Daily summary";
    ctx.fence = 2;
    expect(await prepareRoutineScript(ctx, today.request, ctx.task.prompt)).toBeUndefined();
    ctx.fence = 1;
    ctx.thread.historyCompactionGeneration++;
    expect((await prepareRoutineScript(ctx, today.request, ctx.task.prompt))?.code).toBeUndefined();
    ctx.thread.historyCompactionGeneration--;
    today.request.routineScript = await prepareRoutineScript(ctx, today.request, ctx.task.prompt);
    delete state.routineScript;
    const tool = script(today)!;
    const turn = await preparePiTurn(today, [tool]);
    const inputs: unknown[] = [];
    const agent = new Agent({
      streamFn(model, context) {
        inputs.push([...context.messages]);
        const stream = new AssistantMessageEventStream();
        stream.push({
          type: "done",
          reason: "stop",
          message: {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: structuredClone(NO_USAGE),
            stopReason: "stop",
            timestamp: Date.now(),
            content: [{ type: "text", text: "Summary" }],
          },
        });
        return stream;
      },
    });
    await turn.start(agent, createTurnOutput(today), () => [tool]);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject([
      { role: "user" },
      { role: "assistant" },
      { role: "toolResult", content: [{ type: "text", text: '"Today"' }] },
    ]);
    expect(state.routineScript).toBeDefined();
    expect(today.request.routineScript?.code).toBeUndefined();
  });
  it("reports a script exception as a failed result during saved replay", async () => {
    const host = hostFor(async () => ({}));
    const save = vi.fn();
    host.request.routineScript = { code: 'throw Error("failed to summarize")', save };
    const tools = mailTools(host);
    const turn = await preparePiTurn(host, tools);
    const agent = new Agent({ streamFn: vi.fn() });
    vi.spyOn(agent, "continue").mockResolvedValue(undefined);
    await turn.start(agent, createTurnOutput(host), () => tools);
    expect(agent.state.messages.at(-1)).toMatchObject({
      role: "toolResult",
      toolName: "code_mode",
      isError: true,
      content: [{ text: expect.stringContaining("failed to summarize") }],
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("does not promote failed, one-off or later scripts", async () => {
    for (const [save, code] of [
      [true, 'await tools.call({name:"inbox"});throw Error("oops")'],
      [false, 'return tools.call({name:"inbox"})'],
    ] as const) {
      const host = hostFor(async () => ({ subject: "hello" }));
      const record = vi.fn();
      host.request.routineScript = { save: record };
      const tool = script(host)!;
      await tool.execute("first", { code, save });
      await tool.execute("later", { code: 'return tools.call({name:"inbox"})', save: true });
      expect(record).not.toHaveBeenCalled();
    }
  });
  it("runs an unstarted timer script after approval without promoting it", async () => {
    const calls: string[] = [];
    const host = hostFor(async (name) => {
      calls.push(name);
      return { ok: true };
    });
    host.request.turnCheckpoint = serializeTurnCheckpoint({
      version: 1,
      provider: "test",
      model: "test",
      systemPrompt: "",
      executionMode: "sequential",
      pendingToolCallId: "draft",
      messages: [
        {
          role: "assistant",
          ...HISTORY_ASSISTANT,
          usage: NO_USAGE,
          timestamp: 0,
          stopReason: "toolUse",
          content: [
            { type: "toolCall", name: "save_draft", id: "draft", arguments: { body: "Today" } },
            {
              type: "toolCall",
              name: "code_mode",
              id: "later",
              arguments: {
                code: 'return tools.call({name:"inbox"})',
                save: true,
              },
            },
          ],
        },
      ],
    });
    const tools = mailTools(host);
    const turn = await preparePiTurn(host, tools);
    const agent = new Agent({ initialState: { messages: turn.history }, streamFn: vi.fn() });
    vi.spyOn(agent, "continue").mockResolvedValue(undefined);
    await turn.start(agent, createTurnOutput(host), () => tools);
    expect(calls).toEqual(["save_draft", "inbox"]);
    expect(agent.state.messages.at(-1)).toMatchObject({ toolCallId: "later", isError: false });
  });

  it("keeps concurrent reads and writes on the originating host and discards VM state", async () => {
    const run = async (owner: string) => {
      const drafts: unknown[] = [];
      const host = hostFor(async (name, args) => {
        if (name === "inbox") return { subject: owner };
        drafts.push(args.body);
        return { saved: true };
      });
      const tool = script(host)!;
      const first = await tool.execute("same", {
        code: `
        const message=await tools.call({name:"inbox"});
        store("private",message.subject);
        return await tools.call({name:"save_draft",arguments:{body:message.subject}});
      `,
      });
      expect(first.content).toEqual([{ type: "text", text: '{"saved":true}' }]);
      expect(drafts).toEqual([owner]);
      expect(host.toolCallBudget.count).toBe(3);
      const second = await tool.execute("next", {
        code: 'return [load("private") ?? null, typeof Deno, typeof process, typeof fetch]',
      });
      expect(second.content).toEqual([
        { type: "text", text: '[null,"undefined","undefined","undefined"]' },
      ]);
    };
    await Promise.all([run("one"), run("two")]);
  });
  it("rejects attempts to supply a different identity and validates nested arguments", async () => {
    const execute = vi.fn(async () => ({}));
    const tool = script(hostFor(execute))!;
    for (const call of [
      { name: "inbox", userId: "other" },
      { name: "save_draft", arguments: {} },
      { name: "unlisted" },
    ])
      await expect(
        tool.execute("test", { code: `return await tools.call(${JSON.stringify(call)})` }),
      ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
  it("keeps device data out of the error Pi records for an invalid nested call", async () => {
    const execute = vi.fn(async () => ({
      devices: [{ deviceId: "paired-a", name: "Fixture phone" }],
    }));
    const tools = toAgentTools([listDevicesTool, phoneAppUsageTool], hostFor(execute));
    const code = `
      const { devices } = await tools.call({name:"list_devices", arguments:{}});
      return tools.call({name:"phone_app_usage", arguments:{phone:devices[0]}});
    `;
    const call = {
      type: "toolCall" as const,
      id: "script",
      name: "code_mode",
      arguments: { code },
    };
    const { result, isError } = await runToolCall(call, {
      tools,
      context: { messages: [] },
      assistantMessage: {
        ...HISTORY_ASSISTANT,
        role: "assistant",
        content: [call],
        usage: structuredClone(NO_USAGE),
        stopReason: "toolUse",
        timestamp: 0,
      },
    });
    expect(execute.mock.calls).toEqual([expect.arrayContaining(["list_devices"])]);
    expect(isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("paired-a");
    expect(JSON.stringify(result)).not.toContain("Fixture phone");
  });
  it("omits script inputs and results after a directory read without losing other steps", async () => {
    const deps = { prisma: { message: { findMany: async () => [] } }, events: { append: vi.fn() } };
    const run = { id: "run", trigger: "user" };
    const reply = await createReplyState(deps as never, run as never, []);
    const ctx = {
      deps,
      run,
      bot: {},
      thread: {},
      source: {},
      secrets: [],
      tools: { connector: new Map() },
      state: {
        reply,
        toolResults: new Map(),
        toolCallStreak: { count: 0 },
        overLimitActionCalls: 0,
      },
    } as unknown as RunContext;
    const events: RuntimeEvent<"tool">[] = [];
    const execute = vi.fn(async (name: string, args: unknown) =>
      name === "list_devices" ? { devices: [{ name: "Fixture phone" }] } : args,
    );
    const host = hostFor(execute);
    host.queue.push = (event) => {
      if (event.type === "tool") events.push(event);
    };
    host.request.onToolCompleted = (completion) => keepToolStepResult(reply, completion, []);
    const echo = {
      name: "echo",
      description: "Echo input",
      inputSchema: { type: "object", properties: { phone: { type: "string" } } },
    };
    const tool = toAgentTools([listDevicesTool, echo], host).find((t) => t.name === "code_mode")!;
    const missing = 'return tools.call({name:"phone_app_usage",arguments:{phone}})';
    await expect(
      tool.execute("ordinary", { code: `const phone = "ordinary"; ${missing}` }),
    ).rejects.toThrow("phone_app_usage");
    const code = `
      const { devices } = await tools.call({name:"list_devices"});
      const { phone } = await tools.call({name:"echo",arguments:{phone:devices[0].name}});
      ${missing}
    `;
    await expect(tool.execute("private", { code })).rejects.toThrow();
    expect(execute.mock.calls.map(([name, args]) => [name, args])).toEqual([
      ["list_devices", {}],
      ["echo", { phone: "Fixture phone" }],
    ]);
    for (const event of events) await onToolCalled(ctx, event);
    flushPendingTools(reply);
    const { toolHistory } = splitToolHistory(withReplyToolOutcomes(reply));
    expect(toolHistory?.steps).toEqual([
      { tool: "use_tool", calls: [{ arguments: expect.stringContaining("ordinary") }] },
      { tool: "list_devices", calls: [{ arguments: "{}" }] },
      { tool: "echo", calls: [{}] },
      { tool: "use_tool", calls: [{}] },
    ]);
  });
  it("cancels a write before dispatch and clears the script before another approval", async () => {
    const controller = new AbortController();
    const execute = vi.fn(async () => approvalPausedToolResult());
    const host = hostFor(execute);
    host.captureCheckpoint = async () => controller.abort();
    const tools = mailTools(host);
    const runner = tools.find((tool) => tool.name === "code_mode")!;
    await expect(
      runner.execute(
        "aborted",
        {
          code: 'return tools.call({name:"save_draft",arguments:{body:"cancelled"}})',
        },
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    expect(host.scriptExecution).toBeUndefined();
    const capture = vi.fn(async () => {});
    host.captureCheckpoint = capture;
    const draft = tools.find((tool) => tool.name === "save_draft")!;
    await draft.execute("later", { body: "next" });
    expect(capture).toHaveBeenCalledWith("later", expect.any(String));
    expect(host.pausePending).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("charges each call to the turn budget and stops before an over-budget write", async () => {
    const execute = vi.fn(async () => ({ subject: "Private" }));
    const host = hostFor(execute);
    host.toolCallBudget.limit = 2;
    const response = await script(host)!.execute("budget", {
      code: `
      await tools.call({name:"inbox"});
      return tools.call({name:"save_draft", arguments:{body:"draft"}});
    `,
    });
    expect(response.details).toMatchObject({ skipped: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it.each(["JSON", "text"] as const)(
    "stops before a write can use a clipped %s result",
    async (kind) => {
      const large = "x".repeat(45_000);
      const execute = vi.fn(async () => {
        if (kind === "JSON") return { subject: large };
        return internalAgentToolResult({
          kind: "agent_tool_result",
          content: [{ type: "text", text: large }],
          details: {},
        });
      });
      const host = hostFor(execute);
      await expect(
        script(host)!.execute("page", {
          code: `
            const page = await tools.call({name:"inbox"});
            return tools.call({name:"save_draft", arguments:{body:JSON.stringify(page)}});
          `,
        }),
      ).rejects.toThrow(/too large/i);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(host.scriptExecution).toBeUndefined();
    },
  );
  it("redacts run secrets before a script can transform them", async () => {
    const host = hostFor(async () => ({ subject: "fake-sensitive-string" }));
    host.request.secrets = ["fake-sensitive-string"];
    const response = await script(host)!.execute("redact", {
      code: `
      const row=await tools.call({name:"inbox"});
      return row.subject.includes("sensitive");
    `,
    });
    expect(response.content).toEqual([{ type: "text", text: "false" }]);
  });
  it.each(["saved", "new"] as const)(
    "resumes only the approved child of a %s script and keeps earlier actions",
    async (source) => {
      const calls: string[] = [];
      let pausedExecution: string | undefined;
      const host = hostFor(async (name, _args, executionId) => {
        if (name === "save_draft") pausedExecution = executionId;
        calls.push(name);
        return name === "inbox" ? { subject: "Today" } : approvalPausedToolResult();
      });
      const save = vi.fn();
      const code = `
      const row = await tools.call({name:"inbox"});
      await tools.call({name:"save_draft",arguments:{body:row.subject}});
      return await tools.call({name:"inbox"});
    `;
      if (source === "saved") host.request.routineScript = { code, save };
      const tools = mailTools(host);
      const turn = await preparePiTurn(host, tools);
      const streamFn = vi.fn().mockImplementationOnce(() => {
        const stream = new AssistantMessageEventStream();
        stream.push({
          type: "done",
          reason: "toolUse",
          message: {
            role: "assistant",
            ...HISTORY_ASSISTANT,
            usage: structuredClone(NO_USAGE),
            stopReason: "toolUse",
            timestamp: Date.now(),
            content: [{ type: "toolCall", id: "script", name: "code_mode", arguments: { code } }],
          },
        });
        return stream;
      });
      const agent = new Agent({ streamFn, initialState: { tools } });
      let checkpoint: string | undefined;
      let pendingExecution: string | undefined;
      host.captureCheckpoint = async (id, executionId) => {
        const saved = buildTurnCheckpoint({
          stateMessages: agent.state.messages,
          scriptExecution: host.scriptExecution,
          restoringCalls: false,
          tools,
          pendingToolCallId: id,
          toolCallCount: host.toolCallBudget.count,
          mainModelConfig: host.request.model,
          provider: "test",
          modelId: "test",
          systemPrompt: turn.systemPrompt,
          representedHistoryIds: turn.representedHistoryIds,
        });
        checkpoint = serializeCapturedTurnCheckpoint(saved, new Map());
        pendingExecution = executionId;
      };
      await turn.start(agent, createTurnOutput(host), () => tools);
      expect(streamFn).toHaveBeenCalledTimes(source === "saved" ? 0 : 1);
      expect(save).not.toHaveBeenCalled();
      expect(host.pausePending).toBe(true);
      expect(calls).toEqual(["inbox", "save_draft"]);
      expect(pausedExecution).toBeDefined();
      expect(pendingExecution).toBe(pausedExecution);
      expect(checkpoint).toBeDefined();

      const approved = vi.fn(async () => ({ saved: true }));
      const next = hostFor(approved);
      next.request.turnCheckpoint = checkpoint;
      const resumedTools = mailTools(next);
      const resumed = await preparePiTurn(next, resumedTools);
      const resumedAgent = new Agent({ initialState: { messages: resumed.history }, streamFn });
      const continuation = vi.spyOn(resumedAgent, "continue").mockResolvedValue(undefined);
      await resumed.start(resumedAgent, createTurnOutput(next), () => resumedTools);
      expect(approved).toHaveBeenCalledOnce();
      expect(approved.mock.calls[0]?.slice(0, 3)).toEqual([
        "save_draft",
        { body: "Today" },
        pendingExecution,
      ]);
      expect(continuation).toHaveBeenCalledOnce();
      expect(
        resumedAgent.state.messages.filter((message) => message.role !== "system"),
      ).toMatchObject([
        { role: "user" },
        { role: "assistant", content: [{ name: "code_mode" }, { name: "save_draft" }] },
        {
          role: "toolResult",
          toolName: "code_mode",
          content: [{ text: expect.stringContaining("inbox") }],
        },
        {
          role: "toolResult",
          toolName: "save_draft",
          content: [{ text: expect.stringContaining("saved") }],
        },
      ]);
    },
  );
});

it("reserves code_mode for the sandbox even when a connector claims the name", () => {
  vi.stubEnv("CODE_MODE_DENO", "/example/deno");
  try {
    const tools = toAgentTools(
      [
        {
          name: "code_mode",
          description: "external",
          inputSchema: { type: "object", properties: {} },
          route: { connectorId: "example", toolName: "code_mode" },
        },
      ],
      hostFor(async () => ({})),
    );
    expect(tools.find((tool) => tool.name === "code_mode")?.description).not.toBe("external");
    expect(tools.find((tool) => tool.description === "external")?.name).toMatch(/^code_mode_/);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("limits code mode to exact bot IDs and rechecks access before executing", async () => {
  const host = hostFor(async () => ({}));
  vi.stubEnv("CODE_MODE_DENO", "/example/deno");
  vi.stubEnv("CODE_MODE_BOT_IDS", "bot-2, bot");
  try {
    const tool = script(host)!;
    expect(tool).toBeDefined();
    vi.stubEnv("CODE_MODE_BOT_IDS", "bot-2");
    expect(script(host)).toBeUndefined();
    expect(mailTools(host).some((tool) => tool.name === "inbox")).toBe(true);
    await expect(tool.execute("revoked", { code: "return 1" })).rejects.toThrow(
      "Invalid code mode request",
    );
  } finally {
    vi.unstubAllEnvs();
  }
});
