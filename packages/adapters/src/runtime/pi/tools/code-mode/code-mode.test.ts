import { Agent } from "@earendil-works/pi-agent-core";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  approvalPausedToolResult,
  internalAgentToolResult,
} from "../../../../approvals/approval-effect.js";
import { deliverFinishedShells } from "../../../../computers/sandbox/shell-command-stream.js";
import { routineTimerNonce } from "../../../../routines/routine-coalescing.js";
import { prepareRoutineScript } from "../../../../routines/routine-script.js";
import type { RunContext } from "../../../../runs/assembly/run-context.js";
import { serializeTurnCheckpoint } from "../../../../runs/turn/turn-checkpoint.js";
import { CATALOG_EXECUTE } from "../../../../tools/lazy-tool-catalog.tool-definition.js";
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
import { codeModeRuntime } from "./code-mode.js";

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

it("keeps nested pages intact even near the tool budget without exposing them to the model", async () => {
  const page = { body: "x".repeat(45_000), cursor: "next" };
  const host = hostFor(async () => page);
  const inbox = mailTools(host).find((tool) => tool.name === "inbox")!;
  host.toolCallBudget.limit = 5;
  host.scriptExecution = { id: "script", completed: [] };
  const nested = await inbox.execute("page", {});
  expect(nested.content).toEqual([{ type: "text", text: JSON.stringify(page) }]);
  host.scriptExecution = undefined;
  const direct = await inbox.execute("direct", {});
  expect(JSON.stringify(direct.content)).not.toContain(page.body);
});

// CI supplies a runtime only to this suite so other process tests keep their direct tools.
const testDeno = process.env.TEST_CODE_MODE_DENO;
describe.runIf(Boolean(testDeno || codeModeRuntime("bot")))("isolated code mode", () => {
  beforeEach(() => {
    if (testDeno) vi.stubEnv("CODE_MODE_DENO", testDeno);
  });

  it("records sizes and nested outcomes without storing secrets or raw tool data", async () => {
    const host = hostFor(async () => ({ subject: "hidden rows" }));
    host.request.secrets = ["never-store-this"];
    const record = vi.fn(async () => {});
    host.request.recordCodeMode = record;
    await script(host)!.execute("one", {
      code: '// never-store-this\nawait tools.call({name:"inbox"});return 42',
    });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        replay: false,
        outcome: "returned",
        outputBytes: 2,
        inputBytes: Buffer.byteLength(JSON.stringify({ subject: "hidden rows" })),
        calls: [{ name: "inbox", status: "completed" }],
      }),
    );
    expect(JSON.stringify(record.mock.calls)).not.toMatch(/never-store-this|hidden rows/);
  });
  it("runs a saved inbox script before the next model choice with fresh data and matching scope", async () => {
    const run = {
      id: "write-run",
      trigger: "routine",
      userId: "one",
      spaceId: "space",
      botId: "bot",
      threadId: "thread",
      routineId: "timer",
      clientNonce: routineTimerNonce("timer", "2026-01-01T08:00:00.000Z"),
    };
    const state: Pick<RunContext["state"], "routineScript"> = {};
    let fromOldWorker: string | undefined;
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
        prisma: {
          run: {
            findFirst: async () => ({
              status: "completed",
              task: {
                routineScript: fromOldWorker ?? state.routineScript?.source,
                routineScriptInfo: fromOldWorker ? null : state.routineScript?.info,
              },
            }),
          },
        },
      },
    } as unknown as RunContext;
    const first = hostFor(async () => ({ subject: "Yesterday" }));
    first.request.routineScript = await prepareRoutineScript(ctx, first.request, ctx.task.prompt);
    const code = 'return (await tools.call({name:"inbox"})).subject';
    await script(first)!.execute("initial", { code, save: true });
    expect(state.routineScript).toBeDefined();
    expect(state.routineScript?.source).not.toContain("Yesterday");
    expect(state.routineScript?.info).toMatchObject({ writtenBy: run.id });
    expect(Object.keys(JSON.parse(state.routineScript!.source)).sort()).toEqual(["code", "key"]);
    const writer = run.id;
    run.id = "replay-run";
    const today = hostFor(async () => ({ subject: "Today" }));
    vi.stubEnv("CODE_MODE_BOT_IDS", "other");
    expect(await prepareRoutineScript(ctx, today.request, ctx.task.prompt)).toBeUndefined();
    vi.stubEnv("CODE_MODE_BOT_IDS", "bot");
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
    expect(JSON.stringify(inputs)).not.toContain("tools.call");
    expect(inputs[0]).toMatchObject([
      { role: "user" },
      { role: "assistant" },
      { role: "toolResult", content: [{ type: "text", text: '"Today"' }] },
    ]);
    expect(state.routineScript).toBeDefined();
    expect(state).toMatchObject({ routineScript: { info: { writtenBy: writer, replay: true } } });
    expect(today.request.routineScript?.code).toBeUndefined();
    const oldFormat = z.strictObject({
      key: z.string(),
      code: z.string().min(1).max(16000),
      connectorTools: z.record(z.string(), z.string()).optional(),
    });
    const oldWorker = () => oldFormat.parse(JSON.parse(ctx.state.routineScript!.source));
    const old = oldWorker();
    expect(old.code).toBe(code);
    fromOldWorker = JSON.stringify(old);
    const tomorrow = hostFor(async () => ({ subject: "Tomorrow" }));
    const next = await prepareRoutineScript(ctx, tomorrow.request, ctx.task.prompt);
    expect(next?.code).toBe(code);
    next!.save(code, undefined, "returned");
    expect(oldWorker()).toEqual(old);
    expect(ctx.state.routineScript?.info.writtenBy).toBeUndefined();
  });
  it("saves deferred connector bindings after find_tool and replays them on the next tick", async () => {
    const state: Pick<RunContext["state"], "routineScript"> = {};
    const run = {
      trigger: "routine",
      routineId: "routine-deferred",
      clientNonce: "routine-timer:routine-deferred:2026-12-25T10:00:00.000Z",
      userId: "one",
      spaceId: "space",
      threadId: "thread",
      botId: "bot",
      createdAt: new Date("2026-12-25T10:00:00.000Z"),
    };
    const ctx = {
      run,
      fence: 1,
      source: {},
      thread: { historyCompactionGeneration: 0 },
      task: { prompt: "Check MCP mail" },
      bot: { instructions: "" },
      secrets: [],
      state,
      deps: {
        prisma: {
          run: {
            findFirst: async () => ({
              status: "completed",
              task: {
                routineScript: state.routineScript?.source,
                routineScriptInfo: state.routineScript?.info,
              },
            }),
          },
        },
      },
    } as unknown as RunContext;
    const mcpRunner = {
      name: "mcp_run",
      description: "Run an MCP tool",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" }, arguments: { type: "object" } },
      },
      route: { connectorId: "mcp", toolName: CATALOG_EXECUTE },
    };
    const executed: unknown[] = [];
    const first = hostFor(async (_name, args) => {
      executed.push(args);
      return { subject: "From MCP" };
    });
    first.request.tools = [mcpRunner];
    first.request.routineScript = await prepareRoutineScript(ctx, first.request, ctx.task.prompt);
    // Simulate a prior find_tool call that discovered the deferred connector tools, including one
    // only called on a conditional branch that does not execute on this tick.
    first.toolCallBudget.count = 1;
    first.findToolCalls = 1;
    first.foundConnectorTools = new Map([
      ["srv:list_mail", "mcp"],
      ["srv:notify_team", "mcp"],
      ["srv:unused_tool", "mcp"],
    ]);
    const code =
      'const m = await tools.call({name:"srv:list_mail",arguments:{}}); if (m.urgent) await tools.call({name:"srv:notify_team",arguments:{}}); return m.subject';
    const firstScript = toAgentTools([mcpRunner], first).find((t) => t.name === "code_mode")!;
    await firstScript.execute("initial", { code, save: true });
    expect(state.routineScript).toBeDefined();
    expect(JSON.parse(state.routineScript!.source).connectorTools).toEqual({
      "srv:list_mail": "mcp",
      "srv:notify_team": "mcp",
    });

    const next = hostFor(async (_name, args) => {
      executed.push(args);
      return { subject: "Next MCP" };
    });
    next.request.tools = [mcpRunner];
    next.request.routineScript = await prepareRoutineScript(ctx, next.request, ctx.task.prompt);
    const tool = toAgentTools([mcpRunner], next).find((t) => t.name === "code_mode")!;
    const turn = await preparePiTurn(next, [tool]);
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
            content: [{ type: "text", text: "Done" }],
          },
        });
        return stream;
      },
    });
    await turn.start(agent, createTurnOutput(next), () => [tool]);
    expect(executed).toEqual([
      { id: "srv:list_mail", arguments: {} },
      { id: "srv:list_mail", arguments: {} },
    ]);
    expect(inputs[0]).toMatchObject([
      { role: "user" },
      { role: "assistant" },
      { role: "toolResult", content: [{ type: "text", text: '"Next MCP"' }] },
    ]);
  });
  it("ends a successful quiet replay without a model request and saves it again", async () => {
    const host = hostFor(async () => ({ rows: [] }));
    const code =
      'const page = await tools.call({name:"inbox"}); if (!page.rows.length) return await tools.finishQuietly({}); return page.rows';
    const save = vi.fn();
    host.request.routineScript = { code, save };
    const activity = vi.fn(async () => {});
    host.request.recordCodeMode = activity;
    const events = vi.spyOn(host.queue, "push");
    const tools = mailTools(host);
    host.request.history = [
      { role: "user", content: "Check for updates" },
      { role: "assistant", content: "Yesterday's report" },
    ];
    const turn = await preparePiTurn(host, tools);
    const agent = new Agent({ initialState: { messages: turn.history }, streamFn: vi.fn() });
    expect(agent.state.messages.at(-1)?.role).toBe("assistant");
    const next = vi.spyOn(agent, "continue").mockResolvedValue(undefined);
    const output = createTurnOutput(host);
    await turn.start(agent, output, () => tools);
    expect(events).toHaveBeenCalledWith(
      expect.objectContaining({ name: "inbox", viaCodeMode: true }),
    );
    expect(next).not.toHaveBeenCalled();
    const final = await output.finish(agent, {
      ignoredWrapUp: false,
      fallbackState: { getActive: () => host.activeModel } as Parameters<
        typeof output.finish
      >[1]["fallbackState"],
      providerFailures: new WeakMap(),
      rejectedRequests: [],
    });
    expect(final.streamed).toBe("NO_RESPONSE");
    expect(activity).toHaveBeenCalledWith(
      expect.objectContaining({ replay: true, outcome: "quiet", source: code }),
    );
    expect(save).toHaveBeenCalledWith(code, undefined, "quiet");
  });

  it("does not silence failed checks or treat returned data as a control signal", async () => {
    for (const data of [
      { quiet: true, value: null },
      { error: "offline" },
      { code: 1, stdout: "", stderr: "failed" },
    ]) {
      const failed = !("quiet" in data);
      const host = hostFor(async () => data);
      const save = vi.fn();
      const code =
        'const data = await tools.call({name:"inbox"}); return data.quiet ? data : await tools.finishQuietly({});';
      host.request.routineScript = { code, save };
      const tools = mailTools(host);
      const turn = await preparePiTurn(host, tools);
      const agent = new Agent({ streamFn: vi.fn() });
      const next = vi.spyOn(agent, "continue").mockResolvedValue(undefined);
      const output = createTurnOutput(host);
      await turn.start(agent, output, () => tools);
      expect(next).toHaveBeenCalledOnce();
      expect(output.terminatedReply).toBeUndefined();
      expect(agent.state.messages.at(-1)).toMatchObject({ role: "toolResult", isError: failed });
      expect(save).toHaveBeenCalledTimes(failed ? 0 : 1);
    }
  });

  it("keeps the turn open for a shell result that arrives after a quiet check", async () => {
    const host = hostFor(async (_name, _args, _id, _route, observer) => {
      observer?.onShellStillRunning?.(
        Promise.resolve({ code: 1, stdout: "", stderr: "late failure" }),
      );
      return { running: true, code: null, stdout: "", stderr: "" };
    });
    const save = vi.fn();
    host.request.routineScript = {
      code: 'const check = await tools.call({name:"shell"}); if (!check.stdout) return await tools.finishQuietly({}); return check.stdout;',
      save,
    };
    host.request.tools = [
      { name: "shell", description: "shell", inputSchema: { type: "object", properties: {} } },
    ];
    const tools = toAgentTools(host.request.tools, host);
    const agent = new Agent({ streamFn: vi.fn() });
    const next = vi.spyOn(agent, "continue").mockResolvedValue(undefined);
    const output = createTurnOutput(host);
    await (await preparePiTurn(host, tools)).start(agent, output, () => tools);
    expect(next).toHaveBeenCalledOnce();
    expect(output.terminatedReply).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
    const deliver = vi.fn();
    await deliverFinishedShells(deliver, host.pendingShells, { toolResults: [] });
    expect(deliver).toHaveBeenCalledWith(expect.stringContaining("late failure"));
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

  it("does not promote failed, one-off or later scripts", async ({ onTestFinished }) => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    onTestFinished(() => installLogger(previous));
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
    const approval = hostFor(async () => approvalPausedToolResult());
    approval.request.routineScript = { save: vi.fn() };
    await script(approval)!.execute("pause", {
      code: 'return tools.call({name:"save_draft",arguments:{body:"hello"}})',
      save: true,
    });
    expect(approval.pausePending).toBe(true);
    expect(approval.request.routineScript.save).not.toHaveBeenCalled();
    const attempts = sink.events.filter((e) => e.message === "routine.script_attempt");
    expect(attempts.map((e) => e.outcome)).toEqual([
      "script_error",
      "late",
      "one_off",
      "late",
      "paused",
    ]);
    expect(attempts.map((e) => e.execution)).toEqual([
      "script_error",
      "returned",
      "returned",
      "returned",
      "paused",
    ]);
    expect(attempts.at(-1)).toMatchObject({
      toolCallCount: 1,
      durationMs: expect.any(Number),
      inputBytes: 0,
      outputBytes: 0,
    });
    expect(JSON.stringify(attempts)).not.toMatch(/oops|hello|inbox|tools.call/);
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
  it("rejects attempts to supply a different identity and validates nested arguments", async ({
    onTestFinished,
  }) => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "test", sinks: [sink] }));
    onTestFinished(() => installLogger(previous));
    const execute = vi.fn(async () => {
      throw new Error("private connector error");
    });
    const host = hostFor(execute);
    host.request.routineScript = { save: vi.fn() };
    const tool = script(host)!;
    for (const call of [
      { name: "inbox", userId: "other" },
      { name: "save_draft", arguments: {} },
      { name: "unlisted" },
    ])
      await expect(
        tool.execute("test", { code: `return await tools.call(${JSON.stringify(call)})` }),
      ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    await expect(
      tool.execute("dispatch", { code: 'return await tools.call({name:"inbox"})' }),
    ).rejects.toThrow();
    expect(execute).toHaveBeenCalledTimes(1);
    const attempts = sink.events.filter((e) => e.message === "routine.script_attempt");
    expect(attempts.map((e) => e.toolFailureStage)).toEqual([
      undefined,
      "arguments",
      "unavailable",
      "execute",
    ]);
    expect(JSON.stringify(attempts)).not.toMatch(
      /inbox|unlisted|save_draft|private connector error/,
    );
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
    "stops before a write can use a %s result exceeding the sandbox limit",
    async (kind) => {
      const large = "x".repeat(270_000);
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
      if (source === "saved") expect(checkpoint).not.toContain("const row =");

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
  vi.stubEnv("CODE_MODE_DENO", process.execPath);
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

it("keeps direct tools available when the configured runtime is missing or a directory", () => {
  const host = hostFor(async () => ({}));
  vi.stubEnv("CODE_MODE_BOT_IDS", "");
  try {
    for (const path of [`${process.execPath}/missing-deno`, process.cwd()]) {
      vi.stubEnv("CODE_MODE_DENO", path);
      const names = mailTools(host).map((tool) => tool.name);
      expect(names).not.toContain("code_mode");
      expect(names).toEqual(expect.arrayContaining(["inbox", "save_draft"]));
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it("limits code mode to exact bot IDs and rechecks access before executing", async () => {
  const host = hostFor(async () => ({}));
  vi.stubEnv("CODE_MODE_DENO", process.execPath);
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
