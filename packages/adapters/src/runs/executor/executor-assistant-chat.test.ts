import type { AdapterContext, ConnectorCall } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { FinalizeRunInput, Prisma } from "@rakazo/db";
import { runLeaseTopic } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryRealtimeFanout } from "../../notifications/realtime.js";
import { createRunExecutor } from "./executor.js";
import { executorDeps, fakePrisma, fakeRuntime } from "./executor.test-support.js";

const dispatch =
  vi.fn<
    (input: {
      signal: AbortSignal;
      executionId: string;
      args: unknown;
      route: ConnectorCall["route"];
    }) => Promise<string | Record<string, unknown>>
  >();

function fixture() {
  const bot = {
    id: "bot-1",
    userId: "owner-1",
    spaceId: "space-1",
    archivedAt: null,
    conversationMode: "private",
    computerSwitching: true,
    instructions: "Private bot instructions",
    externalChatId: "server-1" as string | null,
    externalChatRevision: 4 as number | null,
  };
  const thread = {
    id: "thread-1",
    userId: bot.userId,
    spaceId: bot.spaceId,
    memberUserId: bot.userId,
    memberBotId: bot.id,
    botId: null,
    groupId: null as string | null,
    externalConversationId: null as string | null,
    sideChatOfMessageId: null as string | null,
    helperBotId: null as string | null,
  };
  const run = {
    id: "run-1",
    userId: bot.userId,
    botId: bot.id,
    spaceId: bot.spaceId,
    threadId: thread.id,
    bot,
    thread,
    taskId: "task-1",
    externalChatId: bot.externalChatId,
    externalChatRevision: bot.externalChatRevision,
    sourceMessageId: "source-1",
    prompt: "Private run instructions",
    trigger: "user",
    routineId: null,
    delegatedFromRunId: null,
    status: "queued",
    createdAt: new Date(),
    startedAt: null,
    checkpoint: null,
    clientNonce: "send-1",
    leaseOwner: null as string | null,
    leaseFence: 0,
    leaseExpiresAt: null,
  };
  const source = {
    id: run.sourceMessageId,
    externalChat: true,
    threadId: thread.id,
    botId: null,
    role: "user",
    authorUserId: bot.userId,
    replyToMessageId: null,
    replyQuote: null,
    replyQuotes: null,
    nativeCalendarSessionId: null,
    externalTranscriptFor: { is: null },
    clientNonce: "send-1",
    blocks: [{ kind: "text", text: "  Only this message.  " }] as unknown,
    sourceRuns: { some: run },
  };
  const runtime = vi.fn();
  const connection = vi.fn(async () => ({
    server: {
      id: "server-1",
      slug: "private",
      transport: "streamable_http",
      endpoint: "http://127.0.0.1:3001/rakazo/assistant/direct",
    },
    allowAllTools: true,
  }));
  const realtime = new InMemoryRealtimeFanout();
  const shutdown = new AbortController();
  const finalizeRun = vi.fn(async (input: FinalizeRunInput) => {
    if (
      run.status !== "running" ||
      run.leaseOwner !== input.leaseOwner ||
      run.leaseFence !== input.leaseFence
    )
      return false as const;
    run.status = input.outcome;
    return { continuationRunId: null };
  });
  const deps = executorDeps({
    prisma: fakePrisma({
      $connect: async () => undefined,
      $queryRaw: async (sql: TemplateStringsArray) =>
        sql[0]?.includes('SELECT "computerSwitching", "externalChatId"') ? [bot] : [],
      bot: { findUniqueOrThrow: async () => bot },
      botMcpServer: {
        findFirst: connection,
      },
      spaceMember: { findUnique: async () => ({ id: "member-1" }) },
      run: {
        findUnique: async ({ where }: { where: Prisma.RunWhereUniqueInput }) =>
          matches(run, where) ? run : null,
        findUniqueOrThrow: async () => run,
        updateMany: async ({ data }: { data: Prisma.RunUpdateManyArgs["data"] }) => {
          Object.assign(run, data);
          return { count: 1 };
        },
      },
      message: {
        findUnique: async ({ where }: { where: Prisma.MessageWhereUniqueInput }) =>
          matches(source, where) ? source : null,
      },
      attempt: { create: async () => ({ id: "attempt-1" }) },
    }),
    events: { append: vi.fn(), finalizeRun },
    connector: {
      async *execute({ executionId, args, route }: ConnectorCall, { signal }: AdapterContext) {
        const result = await dispatch({ executionId, args, route, signal });
        const data =
          typeof result === "string" ? { content: [{ type: "text", text: result }] } : result;
        yield { type: "result", data };
      },
    },
    runtime: fakeRuntime(runtime),
    realtime,
    shutdownSignal: shutdown.signal,
  });
  const start = (shutdownSignal = shutdown.signal) =>
    createRunExecutor({ ...deps, shutdownSignal }).continueRun(run.id, "worker-1");
  return {
    bot,
    thread,
    run,
    source,
    runtime,
    finalizeRun,
    realtime,
    shutdown,
    start,
    deps,
    connection,
  };
}

function matches(row: Record<string, unknown>, conditions: Record<string, unknown>): boolean {
  return Object.entries(conditions).every(([key, value]) => {
    const stored = row[key];
    if (stored instanceof Date && typeof value === "object" && value && "gt" in value)
      return value.gt instanceof Date && stored > value.gt;
    if (typeof value === "object" && value && typeof stored === "object" && stored)
      return matches(stored as Record<string, unknown>, value as Record<string, unknown>);
    return stored === value;
  });
}

describe("private assistant chat execution", () => {
  beforeEach(() => {
    dispatch.mockReset().mockResolvedValue("Private assistant reply");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends the stored owner text and publishes the reply on the fenced run", async () => {
    const { start, finalizeRun, runtime, deps } = fixture();
    await start();
    expect(deps.events.append).toHaveBeenCalledWith(
      expect.objectContaining({ type: "run.started", runId: "run-1" }),
    );
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        args: { text: "  Only this message.  " },
        route: expect.objectContaining({
          resourceId: "server-1",
          resourceRevision: 4,
          toolName: "assistant_chat",
        }),
      }),
    );
    expect(finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        outcome: "completed",
        leaseOwner: "worker-1",
        leaseFence: 1,
        blocks: [{ kind: "text", text: "Private assistant reply" }],
      }),
    );
    expect(runtime).not.toHaveBeenCalled();
  });

  it.each([
    [
      "another author",
      (f: ReturnType<typeof fixture>) => {
        f.source.authorUserId = "other-user";
      },
    ],
    [
      "another member's thread",
      (f: ReturnType<typeof fixture>) => {
        f.thread.memberUserId = "other-user";
      },
    ],
    [
      "a shared bot",
      (f: ReturnType<typeof fixture>) => {
        f.bot.conversationMode = "shared";
      },
    ],
    [
      "another space",
      (f: ReturnType<typeof fixture>) => {
        f.thread.spaceId = "space-2";
      },
    ],
    [
      "a group",
      (f: ReturnType<typeof fixture>) => {
        f.thread.groupId = "group-1";
      },
    ],
    [
      "a connected channel",
      (f: ReturnType<typeof fixture>) => {
        f.thread.externalConversationId = "connected-1";
      },
    ],
    [
      "a side chat",
      (f: ReturnType<typeof fixture>) => {
        f.thread.sideChatOfMessageId = "parent-message";
      },
    ],
    [
      "a schedule",
      (f: ReturnType<typeof fixture>) => {
        f.run.trigger = "routine";
      },
    ],
    [
      "a bot message",
      (f: ReturnType<typeof fixture>) => {
        f.run.trigger = "bot_message";
      },
    ],
    [
      "a changed binding",
      (f: ReturnType<typeof fixture>) => {
        f.bot.externalChatRevision = 5;
      },
    ],
    [
      "a removed binding",
      (f: ReturnType<typeof fixture>) => {
        f.bot.externalChatId = null;
      },
    ],
    [
      "an unpinned run for a bound bot",
      (f: ReturnType<typeof fixture>) => {
        f.run.externalChatId = null;
        f.run.externalChatRevision = null;
      },
    ],
    [
      "an attachment",
      (f: ReturnType<typeof fixture>) => {
        f.source.blocks = [
          { kind: "text", text: "Private text" },
          { kind: "file", name: "private" },
        ];
      },
    ],
  ] as const)("fails closed for %s", async (_label, change) => {
    const f = fixture();
    change(f);
    await f.start();
    expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "failed" }),
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("stops waiting when Stop invalidates the lease", async () => {
    const { start, run, realtime, finalizeRun } = fixture();
    const started = deferred<AbortSignal>();
    const reply = deferred<string>();
    dispatch.mockImplementation(({ signal }) => {
      started.resolve(signal);
      return reply.promise;
    });
    const result = start();
    const signal = await started.promise;
    run.status = "cancelled";
    await realtime.publish(runLeaseTopic(run.id), "");
    await result;
    expect(signal.aborted).toBe(true);
    reply.resolve("Late reply");
    expect(finalizeRun).not.toHaveBeenCalled();
  });

  it("withholds a reply if the binding was revoked while waiting", async () => {
    const f = fixture();
    dispatch.mockImplementation(async () => {
      f.bot.externalChatRevision = 5;
      return "Late reply";
    });
    await f.start();
    expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "failed" }),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("retains the same source and binding when another attempt resumes after shutdown", async () => {
    const f = fixture();
    const started = deferred<AbortSignal>();
    const reply = deferred<string>();
    dispatch.mockImplementationOnce(({ signal }) => {
      started.resolve(signal);
      return reply.promise;
    });
    const first = f.start();
    const signal = await started.promise;
    f.shutdown.abort();
    await first;
    expect(signal.aborted).toBe(true);
    expect(f.run.status).toBe("queued");
    expect(f.finalizeRun).not.toHaveBeenCalled();
    await f.start(new AbortController().signal);
    expect(dispatch).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = dispatch.mock.calls;
    expect(firstCall![0].executionId).toBeTruthy();
    expect(secondCall![0].executionId).toBe(firstCall![0].executionId);
    expect(secondCall![0].route).toEqual(firstCall![0].route);
    expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "completed", leaseFence: 2 }),
    );
    expect(f.runtime).not.toHaveBeenCalled();
    reply.resolve("Late reply from the old attempt");
  });

  it("allows retry when the connector was unavailable before dispatch", async () => {
    const f = fixture();
    f.deps.connector = undefined;
    await f.start();
    expect(f.finalizeRun.mock.calls[0]![0]).toMatchObject({ outcome: "failed", retryable: true });
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("keeps delivery uncertain when access is lost after a dispatch and shutdown", async () => {
    const f = fixture();
    const started = deferred<AbortSignal>();
    const reply = deferred<string>();
    dispatch.mockImplementationOnce(({ signal }) => {
      started.resolve(signal);
      return reply.promise;
    });
    const first = f.start();
    await started.promise;
    f.shutdown.abort();
    await first;
    f.connection.mockRejectedValue(new Error("Access revoked"));
    await f.start(new AbortController().signal);
    const [outcome] = f.finalizeRun.mock.calls[0]!;
    expect(outcome).toMatchObject({
      outcome: "failed",
      error: expect.stringContaining("Check the connected chat"),
    });
    expect(outcome).not.toHaveProperty("retryable", true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    reply.resolve("Late reply");
  });

  it("reports uncertainty once without model fallback or connector error details", async () => {
    const f = fixture();
    dispatch.mockRejectedValue(new Error("UNSAFE_CONNECTOR_DETAILS"));
    await f.start();
    const [outcome] = f.finalizeRun.mock.calls[0]!;
    expect(outcome).toMatchObject({
      outcome: "failed",
      error: expect.stringContaining("Check the connected chat"),
    });
    expect(JSON.stringify(outcome)).not.toContain("UNSAFE_CONNECTOR_DETAILS");
    expect(outcome).not.toHaveProperty("retryable", true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it.each([
    ["denied", "The send was declined."],
    ["dispatched", "A send request was accepted."],
  ])("reports a %s delivery without offering a retry", async (delivery, message) => {
    const f = fixture();
    dispatch.mockResolvedValue({
      isError: true,
      _meta: { "rakazo.dev/delivery": delivery },
      content: [{ type: "text", text: "Private connector details" }],
    });
    await f.start();
    const [outcome] = f.finalizeRun.mock.calls[0]!;
    expect(outcome).toMatchObject({ outcome: "failed", error: expect.stringContaining(message) });
    expect(outcome).not.toHaveProperty("retryable", true);
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("aborts an unresponsive connector at the turn deadline", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const started = deferred<AbortSignal>();
    dispatch.mockImplementation(({ signal }) => {
      started.resolve(signal);
      return new Promise(() => {});
    });
    const result = f.start();
    const signal = await started.promise;
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await result;
    expect(signal.aborted).toBe(true);
    expect(f.finalizeRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "failed" }),
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(f.runtime).not.toHaveBeenCalled();
  });
});
