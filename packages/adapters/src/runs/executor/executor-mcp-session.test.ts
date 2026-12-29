import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { AppendEventInput, Prisma } from "@rakazo/db";
import { appendEventInTransaction } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RemoteConnectorDependencies } from "../../integrations/installed-connectors.js";
import { InstalledConnectorProvider } from "../../integrations/installed-connectors.js";
import { createRunExecutor } from "./executor.js";
import { executorDeps, fakeRuntime } from "./executor.test-support.js";

vi.mock("../../computers/computer-lifecycle.js", async (importOriginal) =>
  (await import("./executor.test-support.js")).fakeComputerLifecycle(importOriginal),
);

const publicResolver = async () => [{ address: "203.0.113.10", family: 4 as const }];

/**
 * Streamable HTTP server that keeps its state per mcp-session-id, like a stateful
 * executor: `get_pause` stores a paused execution under the calling session and
 * `get_resume` only knows it in that same session. A resume in a fresh session is
 * answered with the JSON-RPC error a real server sends: "Paused execution is unknown".
 */
function statefulMcpServer() {
  const sessions = new Set<string>();
  const paused = new Map<string, string>();
  const toolCalls: Array<{ session: string | null; tool: string }> = [];
  const deletes: Array<string | null> = [];
  let initializations = 0;
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const session = request.headers.get("mcp-session-id");
    if (request.method === "GET") return new Response(null, { status: 405 });
    if (request.method === "DELETE") {
      deletes.push(session);
      if (session) sessions.delete(session);
      return new Response(null, { status: 202 });
    }
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const message = JSON.parse(await request.text()) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const respond = (body: Record<string, unknown>, responseInit?: ResponseInit) =>
      Response.json({ jsonrpc: "2.0", id: message.id, ...body }, responseInit);
    if (message.method === "initialize") {
      initializations += 1;
      const id = `session-${initializations}`;
      sessions.add(id);
      return respond(
        {
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "stateful", version: "1" },
          },
        },
        { headers: { "mcp-session-id": id } },
      );
    }
    if (!session || !sessions.has(session)) return new Response(null, { status: 404 });
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === "tools/list") {
      return respond({
        result: {
          tools: [
            {
              name: "get_pause",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: true },
            },
            {
              name: "get_resume",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: true },
            },
          ],
        },
      });
    }
    if (message.method === "tools/call") {
      const tool = message.params?.name ?? "";
      toolCalls.push({ session, tool });
      if (tool === "get_pause") {
        const executionId = `exec-of-${session}`;
        paused.set(session, executionId);
        return respond({
          result: {
            content: [{ type: "text", text: "waiting for interaction" }],
            structuredContent: { status: "waiting_for_interaction", executionId },
          },
        });
      }
      if (tool === "get_resume") {
        if (paused.get(session) !== message.params?.arguments?.executionId) {
          return respond({
            error: {
              code: -32000,
              message: `Paused execution is unknown: ${String(
                message.params?.arguments?.executionId,
              )}`,
            },
          });
        }
        paused.delete(session);
        return respond({
          result: { content: [{ type: "text", text: "resumed" }] },
        });
      }
    }
    return new Response(null, { status: 202 });
  });
  const install = {
    id: "mcp-stateful",
    kind: "mcp",
    name: "Stateful MCP",
    source: "https://mcp.example.test/mcp",
    secretId: null,
    createdAt: new Date(0),
    config: { preset: "custom", auth: { type: "none" } },
  };
  return {
    fetch,
    install,
    toolCalls,
    deletes,
    initializations: () => initializations,
  };
}

/** One scripted attempt of the fake runtime; swapped between continueRun passes. */
type AttemptScript = (request: AgentRunRequest) => AsyncGenerator<AgentRuntimeEvent>;

async function executorHarness(server: ReturnType<typeof statefulMcpServer>) {
  const run = {
    id: "run-1",
    botId: "bot-1",
    threadId: "thread-1",
    taskId: "task-1",
    spaceId: "space-1",
    userId: "user-1",
    status: "queued",
    trigger: "user",
    sourceMessageId: null,
    leaseFence: 0,
    leaseOwner: null,
    checkpoint: null,
  };
  const attempts: AttemptScript[] = [];
  const toolResults: unknown[] = [];
  const runtimeRun = vi.fn(async function* (request: AgentRunRequest) {
    const script = attempts.shift();
    if (script) yield* script(request);
  });
  const events: AppendEventInput[] = [];
  const prisma = {
    space: {
      findUniqueOrThrow: async () => ({
        organization: {
          allowPersonalMcp: true,
          allowCustomApis: true,
          allowPermanentApprovals: true,
        },
      }),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
    },
    organizationModelConnection: { findMany: async () => [] },
    spaceMember: { findUnique: vi.fn(async () => ({ id: "member-1" })) },
    user: { findUnique: vi.fn(async () => null) },
    run: {
      findUnique: vi.fn(async () => run),
      findUniqueOrThrow: vi.fn(async (args?: { select?: { prompt?: boolean } }) =>
        args?.select?.prompt
          ? {
              id: run.taskId,
              prompt: "Pause and resume",
            }
          : run,
      ),
      update: vi.fn(async () => run),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(run, data);
        return { count: 1 };
      }),
    },
    chatGroup: { findMany: vi.fn(async () => []) },
    bot: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.botId,
        name: "Assistant",
        title: "Assistant",
        description: "Test assistant",
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
        computerId: "computer-1",
        computerSwitching: false,
        memoryScope: null,
        computer: { id: "computer-1", scope: "dedicated" },
      })),
      findMany: vi.fn(async () => []),
    },
    attempt: {
      count: vi.fn(async () => 0),
      create: vi.fn(async () => ({ id: "attempt-1" })),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    thread: {
      update: vi.fn(async () => ({
        nextMessageSeq: 1,
        nextEventSeq: events.length + 1,
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.threadId,
        groupId: null,
        historyCompactionSummary: null,
        historyCompactedUpToSeq: null,
        nextMessageSeq: 3,
      })),
    },
    event: {
      create: vi.fn(async ({ data }: { data: AppendEventInput }) => {
        events.push(data);
        return { ...data, seq: events.length };
      }),
    },
    message: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...data })),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
    },

    computer: { updateMany: vi.fn(async () => ({ count: 1 })) },
    connection: { findMany: vi.fn(async () => []) },
    userModelPreference: {
      findFirst: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown> | null>>(
        async () => null,
      ),
    },
    secret: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    userModelCredential: { findFirst: vi.fn(async () => null) },
    spaceSettingOverride: { findUnique: vi.fn(async () => null) },
    userModelRoleChoice: { findMany: vi.fn(async () => []) },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({
        defaultModelProvider: "openrouter",
        defaultModelId: "fixture-model",
      })),
    },
    spacePolicy: { findUnique: async () => null },
    taughtSkill: { findMany: vi.fn(async () => []) },
    vaultCredential: { findMany: vi.fn(async () => []) },
    agentSkill: { findMany: vi.fn(async () => []) },
    scratchpadItem: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
    steeringMessage: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    capabilityInstall: {
      findMany: vi.fn(async () => [server.install]),
      findFirst: vi.fn(async () => server.install),
    },
    externalEffect: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: `effect-${data.idempotencyKey}`,
        ...data,
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    userActionApprovalRule: {
      findMany: vi.fn(async () => [
        { effect: "always_allow", matchKind: "tool", matchValue: "get_resume" },
      ]),
    },
    userActionAutoReviewPreference: { findUnique: vi.fn(async () => null) },
    computerExecutionLease: {
      updateManyAndReturn: vi.fn(async () => [{ fence: 1 }]),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    $queryRaw: vi.fn(async () => [{ id: "row-1", scope: "dedicated" }]),
    $transaction: vi.fn(
      async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(prisma),
    ),
  };
  const remote: RemoteConnectorDependencies = {
    fetch: server.fetch as unknown as typeof globalThis.fetch,
    resolveHostname: publicResolver,
  };
  const connector = new InstalledConnectorProvider(prisma as never, {} as never, remote);
  // Like the real finalizeRun's lease fence: only the attempt that still owns
  // the run row finalizes it; a stale attempt's finalisation returns false.
  const finalizeRun = vi.fn(async (input: { leaseOwner?: string; leaseFence?: number }) =>
    input.leaseFence === run.leaseFence && input.leaseOwner === run.leaseOwner
      ? { continuationRunId: null }
      : false,
  );
  const pauseRunForInput = vi.fn(async () => {
    // The real pause releases the lease: waiting_input with no owner.
    run.status = "waiting_input";
    run.leaseOwner = null;
    return { continuationRunId: null };
  });
  const executor = createRunExecutor(
    executorDeps({
      deploymentModelKey: "fixture-model-key",
      prisma,
      connector,
      runtime: fakeRuntime(runtimeRun),
      sandbox: {
        describe: () => ({ capabilities: { graphical: false } }),
        writeFile: vi.fn(async () => undefined),
        async *exportWorkspace() {
          yield* [];
        },
      },
      events: {
        append: vi.fn(async (event: AppendEventInput) =>
          appendEventInTransaction(prisma as unknown as Prisma.TransactionClient, event),
        ),
        finalizeRun,
        pauseRunForInput,
        notify: vi.fn(async () => undefined),
      },
    }),
  );
  return {
    executor,
    run,
    attempts,
    toolResults,
    pauseRunForInput,
    finalizeRun,
    connector,
    prisma,
  };
}

function catalogCall(executionId?: string) {
  return {
    type: "tool" as const,
    name: "installed_execute_tool",
    args: executionId
      ? { id: "mcp-stateful:get_resume", arguments: { executionId } }
      : { id: "mcp-stateful:get_pause", arguments: {} },
    executionId: executionId ? "call-2" : "call-1",
  };
}

describe("run-scoped MCP sessions across attempts", () => {
  it("restores both installed call formats without embedding source labels in catalog instructions", async () => {
    const server = statefulMcpServer();
    const { connector, run } = await executorHarness(server);
    const context = {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: run.botId,
      runId: run.id,
      operationId: run.id,
      traceId: "trace",
      signal: new AbortController().signal,
    };
    try {
      const deferred = await connector.discoverTools({ ...context, mcpDiscovery: "deferred" });
      expect(JSON.stringify(deferred)).not.toContain(server.install.name);
      const resumed = await connector.discoverTools({ ...context, mcpDiscovery: "resume" });
      expect(resumed.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(["get_resume", "installed_execute_tool"]),
      );
    } finally {
      connector.endRun(run.id);
    }
  });

  it.each(["user", "created", "follow_up", "messaging"])(
    "does not open a remote MCP session for a %s turn without tools",
    async (trigger) => {
      const server = statefulMcpServer();
      const { executor, run, attempts, finalizeRun } = await executorHarness(server);
      run.trigger = trigger;
      let offered: string[] = [];
      attempts.push(async function* chat(request) {
        offered = request.tools.map((tool) => tool.name);
        yield { type: "done", text: "Hello!" };
      });
      await executor.continueRun(run.id, "worker-1");
      expect(offered.includes("installed_search_tools")).toBe(trigger !== "created");
      expect(offered).not.toContain("get_pause");
      expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "completed" }));
      expect(server.fetch).not.toHaveBeenCalled();
    },
  );

  it("keeps the session when the attempt ends on an ask, so the resumed attempt resumes the paused execution", async () => {
    const server = statefulMcpServer();
    const { executor, run, attempts, toolResults, pauseRunForInput } =
      await executorHarness(server);

    attempts.push(async function* pauseAttempt(request: AgentRunRequest) {
      const call = catalogCall();
      yield call;
      const result = await request.executeTool?.(call.name, call.args, call.executionId);
      toolResults.push(result);
      // The real cleanup path: consumeRunEvents returns on the ask and
      // withRuntimeCleanup aborts this attempt's signal on the way out.
      yield { type: "ask", text: "Continue with the recorded change?" };
    });
    await executor.continueRun(run.id, "worker-1");

    expect(pauseRunForInput).toHaveBeenCalledTimes(1);
    expect(toolResults[0]).toMatchObject({
      structuredContent: { status: "waiting_for_interaction" },
    });
    const executionId = (toolResults[0] as { structuredContent: { executionId: string } })
      .structuredContent.executionId;
    // The aborted attempt must not have closed the run's session.
    expect(server.deletes).toEqual([]);
    expect(server.initializations()).toBe(1);

    attempts.push(async function* resumeAttempt(request: AgentRunRequest) {
      const call = catalogCall(executionId);
      yield call;
      const result = await request.executeTool?.(call.name, call.args, call.executionId);
      toolResults.push(result);
      yield { type: "done", text: "Resumed and finished." };
    });
    await executor.continueRun(run.id, "worker-1");

    expect(toolResults[1]).toMatchObject({ content: [{ text: "resumed" }] });
    expect(server.initializations()).toBe(1);
    expect(server.toolCalls.map((call) => call.session)).toEqual(["session-1", "session-1"]);
    // The completed run ends its lifetime, which closes the session.
    expect(server.deletes).toEqual(["session-1"]);
  });

  it("closes the session when the run is cancelled while the attempt runs", async () => {
    const server = statefulMcpServer();
    const { executor, run, attempts } = await executorHarness(server);

    attempts.push(async function* workingAttempt(request: AgentRunRequest) {
      const call = catalogCall();
      yield call;
      await request.executeTool?.(call.name, call.args, call.executionId);
      // Keep events flowing so the consumer's lease check sees the cancellation.
      for (let index = 0; index < 80; index += 1) {
        yield { type: "progress", text: "working" };
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    });
    const cancelled = executor.continueRun(run.id, "worker-1");
    await vi.waitFor(() => expect(server.toolCalls).toHaveLength(1));
    run.status = "cancelled";
    run.leaseOwner = null;
    await cancelled;

    await vi.waitFor(() => expect(server.deletes).toEqual(["session-1"]));
  });

  it("ends the paused run's sessions through the connector when it finalized elsewhere", async () => {
    const server = statefulMcpServer();
    const { executor, run, attempts, connector } = await executorHarness(server);
    const endRun = vi.spyOn(connector, "endRun");

    attempts.push(async function* pauseAttempt(request: AgentRunRequest) {
      const call = catalogCall();
      yield call;
      await request.executeTool?.(call.name, call.args, call.executionId);
      yield { type: "ask", text: "Continue with the recorded change?" };
    });
    await executor.continueRun(run.id, "worker-1");
    expect(server.deletes).toEqual([]);

    // The run was cancelled (or finished) while it waited; another worker owns
    // its finalisation. This worker's next touch must release its run state.
    run.status = "cancelled";
    run.leaseOwner = null;
    await executor.continueRun(run.id, "worker-1");

    expect(endRun).toHaveBeenCalledWith("run-1");
    await vi.waitFor(() => expect(server.deletes).toEqual(["session-1"]));
  });

  it("keeps the recovered attempt's session when a stale attempt's finalisation is fenced out", async () => {
    const server = statefulMcpServer();
    const { executor, run, attempts, toolResults, finalizeRun } = await executorHarness(server);

    const stalled = deferred();
    attempts.push(async function* staleAttempt(request: AgentRunRequest) {
      const call = catalogCall();
      yield call;
      toolResults.push(await request.executeTool?.(call.name, call.args, call.executionId));
      // The lease expires under this attempt; it learns that only after unwinding.
      await stalled.promise;
      throw new Error("stale attempt unwinds");
    });
    const stale = executor.continueRun(run.id, "worker-1");
    await vi.waitFor(() => expect(server.toolCalls).toHaveLength(1));
    const executionId = (toolResults[0] as { structuredContent: { executionId: string } })
      .structuredContent.executionId;

    // The same process recovered the run under a newer fence while the stale
    // attempt hung; the recovered attempt owns the run and its session now.
    run.leaseFence += 1;
    const resumeGate = deferred();
    attempts.push(async function* recoveredAttempt(request: AgentRunRequest) {
      const call = catalogCall(executionId);
      yield call;
      await resumeGate.promise;
      toolResults.push(await request.executeTool?.(call.name, call.args, call.executionId));
      yield { type: "done", text: "Recovered." };
    });
    const recovered = executor.continueRun(run.id, "worker-1");

    stalled.resolve();
    await stale;
    // The stale attempt's fenced-out finalisation returned false and must not
    // close the session the recovered attempt is about to use.
    expect(finalizeRun).toHaveBeenCalledTimes(1);
    expect(await finalizeRun.mock.results[0]?.value).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.deletes).toEqual([]);

    resumeGate.resolve();
    await recovered;
    expect(toolResults[1]).toMatchObject({ content: [{ text: "resumed" }] });
    expect(server.initializations()).toBe(1);
    expect(server.toolCalls.map((call) => call.session)).toEqual(["session-1", "session-1"]);
    // The recovered attempt's own finalisation ends the run's session.
    expect(server.deletes).toEqual(["session-1"]);
  });

  it("keeps the session when a stale attempt observes lease loss after the recovered attempt paused", async () => {
    const server = statefulMcpServer();
    const { executor, run, attempts, toolResults } = await executorHarness(server);

    const stalled = deferred();
    attempts.push(async function* staleAttempt(request: AgentRunRequest) {
      const call = catalogCall();
      yield call;
      toolResults.push(await request.executeTool?.(call.name, call.args, call.executionId));
      await stalled.promise;
      // Wait out the consumer's once-a-second lease check, so the next event
      // observes the recovered attempt's pause instead of skipping the check.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      yield { type: "progress", text: "working" };
    });
    const stale = executor.continueRun(run.id, "worker-1");
    await vi.waitFor(() => expect(server.toolCalls).toHaveLength(1));
    const executionId = (toolResults[0] as { structuredContent: { executionId: string } })
      .structuredContent.executionId;

    // The same process recovered the run under a newer fence, and that attempt
    // paused for input: the row is waiting_input with no lease owner, holding
    // the session for the resume that answers it.
    attempts.push(async function* recoveredPause() {
      yield { type: "ask", text: "Check the recorded change?" };
    });
    await executor.continueRun(run.id, "worker-1");
    expect(run.status).toBe("waiting_input");
    expect(run.leaseOwner).toBeNull();

    stalled.resolve();
    await stale;
    // The stale attempt saw a run it no longer owns; the paused, ownerless row
    // must keep the session for the resume.
    expect(server.deletes).toEqual([]);

    attempts.push(async function* resumeAttempt(request: AgentRunRequest) {
      const call = catalogCall(executionId);
      yield call;
      toolResults.push(await request.executeTool?.(call.name, call.args, call.executionId));
      yield { type: "done", text: "Resumed after recovery." };
    });
    await executor.continueRun(run.id, "worker-1");

    expect(toolResults[1]).toMatchObject({ content: [{ text: "resumed" }] });
    expect(server.initializations()).toBe(1);
    expect(server.toolCalls.map((call) => call.session)).toEqual(["session-1", "session-1"]);
    expect(server.deletes).toEqual(["session-1"]);
  });

  it("ends the session when the heartbeat detects the cancellation before the event consumer does", async () => {
    vi.useFakeTimers();
    try {
      const server = statefulMcpServer();
      const { executor, run, attempts, finalizeRun, prisma } = await executorHarness(server);

      const opened = deferred();
      const gated = deferred();
      attempts.push(async function* workingAttempt(request: AgentRunRequest) {
        const call = catalogCall();
        yield call;
        await request.executeTool?.(call.name, call.args, call.executionId);
        opened.resolve();
        // No further events flow, so the consumer cannot observe the
        // cancellation itself; only the heartbeat can.
        await gated.promise;
        yield { type: "progress", text: "working" };
      });
      const attempt = executor.continueRun(run.id, "worker-1");
      await opened.promise;

      // The run is cancelled elsewhere. The heartbeat's next renewal must fail,
      // so let it see the row the way the real database would.
      run.status = "cancelled";
      run.leaseOwner = null;
      const updateMany = prisma.run.updateMany;
      prisma.run.updateMany = vi.fn(
        async (args: { where?: { status?: string }; data?: Record<string, unknown> }) =>
          args.where?.status === "running" && run.status !== "running"
            ? { count: 0 }
            : updateMany(args as { data: Record<string, unknown> }),
      );

      await vi.advanceTimersByTimeAsync(60_000);
      gated.resolve();
      await attempt;
      // The consumer exits on the invalidated lease before its own check marks
      // anything; the row the attempt leaves behind must still end the session.
      expect(finalizeRun).not.toHaveBeenCalled();
      expect(server.toolCalls.map((call) => call.session)).toEqual(["session-1"]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(server.deletes).toEqual(["session-1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
